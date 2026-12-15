"""Regresiones de transporte, persistencia, control y medición."""
from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from fixtures import TOKENS, command, env, envelope, make_ca, make_leaf, node_config, server, tls_context

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from edge_http import EdgeClient, encoded_json
from local_state import read_json, save_atomic
from simulator import VirtualNode


def ack(raw):
    message = json.loads(raw)
    return envelope({key: message[key] for key in ('node_id', 'seq')})


class Regressions(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name)
        tokens = patch.dict(os.environ, TOKENS)
        tokens.start()
        self.addCleanup(tokens.stop)

    def node(self, port, **kwargs):
        return VirtualNode(node_config(), dict(edge_url=f'http://127.0.0.1:{port}', timeout_s=0.12),
                           self.directory, **kwargs)

    def config(self, port, samples=None, nodes=None, **kwargs):
        config = dict(common=dict(edge_url=f'http://127.0.0.1:{port}', timeout_s=0.2,
                                  config_poll_seconds=0.08, seed=-1701),
                      nodes=nodes if nodes is not None else [node_config(i) for i in range(1, 4)])
        config['common'].update(kwargs)
        if samples is not None:
            config['experiment'] = {'originals_per_node': samples}
        path = self.directory / 'config.json'
        save_atomic(path, config)
        return path

    def cli(self, config, state, *args, code=0):
        result = subprocess.run(command(config, state, *args), env=env(), capture_output=True, timeout=18)
        self.assertEqual(result.returncode, code, (result.stdout, result.stderr))
        return result

    def test_transient_statuses_timeout_and_identical_wire_payload(self):
        posts = []
        statuses = [408, 429, 500, 501, 502, 503, 504, 507, 599, 'timeout', 201]

        def dispatch(_, path, headers, raw):
            self.assertEqual(path, '/api/v1/telemetry')
            self.assertEqual(headers['Authorization'], 'Bearer ' + TOKENS['SIM_TEST_1'])
            status = statuses[len(posts)]
            posts.append(raw)
            if status == 'timeout':
                time.sleep(0.4)
                status = 201
            return status, ack(raw), {}

        records = []
        with server(dispatch) as port:
            node = self.node(port, record=records.append)
            generated = node.generate_pending()
            for _ in statuses[:-1]:
                self.assertEqual(node.send_pending(), 'retry')
                self.assertEqual(node.state['pending'], generated)
            self.assertEqual(node.send_pending(), 'accepted')
        self.assertEqual(posts, [encoded_json(generated)] * len(statuses))
        self.assertEqual([r['http_status'] for r in records], statuses[:-2] + [None, 201])
        self.assertEqual([r['attempt'] for r in records], list(range(1, len(statuses) + 1)))
        self.assertEqual([r['result'] for r in records], ['http_transient'] * 9 + ['timeout', 'accepted_new'])
        self.assertEqual(node.state['generated'], 1)
        self.assertEqual(node.state['retries'], 10)
        self.assertGreaterEqual(records[-2]['duration_ms'], 100)
        for record in records:
            self.assertEqual((record['node_id'], record['seq'], record['tls']), (node.node_id, 1, False))
            self.assertGreater(record['duration_ms'], 0)
            self.assertNotIn(TOKENS['SIM_TEST_1'], json.dumps(record))
            start = datetime.fromisoformat(record['started_utc'].replace('Z', '+00:00'))
            end = datetime.fromisoformat(record['ended_utc'].replace('Z', '+00:00'))
            self.assertAlmostEqual((end - start).total_seconds() * 1000, record['duration_ms'], delta=50)

    def test_invalid_success_ack_retries_only_same_original(self):
        responses = []
        posts = []

        def dispatch(_, __, ___, raw):
            posts.append(raw)
            return responses.pop(0)

        with server(dispatch) as port:
            records = []
            node = self.node(port, record=records.append)
            original = node.generate_pending()
            ident = {'node_id': node.node_id, 'seq': 1}
            responses[:] = [(201, envelope(dict(ident, node_id='wrong')), {}),
                            (200, envelope(dict(ident, seq=2)), {}),
                            (200, envelope(dict(ident, seq=True)), {}),
                            (201, dict(envelope(ident), meta={'api_version': 'v2'}), {}),
                            (201, b'{"ok":true', {}),
                            (200, b' ' * 16385, {}),
                            (204, b'', {}),
                            (200, envelope(ident), {'Content-Length': '1000'}),
                            (200, envelope(ident), {})]
            for _ in range(len(responses) - 1):
                self.assertEqual(node.send_pending(), 'retry')
                self.assertEqual(node.state['pending'], original)
            self.assertEqual(node.send_pending(), 'accepted')
        self.assertEqual(posts, [encoded_json(original)] * 9)
        self.assertEqual([record['result'] for record in records],
                         ['invalid_ack'] * 7 + ['transport', 'accepted_duplicate'])
        self.assertEqual(node.state['duplicates'], 1)

    def test_permanent_blocks_node_then_stays_blocked_after_restart(self):
        for status in (400, 401, 403, 409, 422):
            with self.subTest(status=status), tempfile.TemporaryDirectory() as state_dir:
                posts = []

                def dispatch(method, _, __, raw):
                    if method == 'POST':
                        posts.append(raw)
                    return status, {}, {}

                with server(dispatch) as port:
                    config = self.config(port, nodes=[node_config()])
                    self.cli(config, state_dir, '--initialize', '--duration', '5', code=1)
                    state = read_json(Path(state_dir) / 'virtual-test-1.json')
                    self.assertEqual(state['blocked']['http_status'], status)
                    self.assertEqual(encoded_json(state['blocked']['original']), posts[0])
                    self.assertEqual(state['generated'], 1)
                    self.cli(config, state_dir, '--duration', '5', code=1)
                    self.assertEqual(len(posts), 1)

    def test_pending_remains_intact_and_config_is_monotonic(self):
        remote = {'node_id': 'virtual-test-1', 'version': 4, 'interval_ms': 2000}
        status = 200

        def dispatch(*_):
            return status, envelope(remote), {}

        with server(dispatch) as port:
            node = self.node(port)
            message = encoded_json(node.generate_pending())
            self.assertTrue(node.fetch_config())
            for version, interval_ms in [(3, 9000), (4, 1000), (5, 1), (True, 1000)]:
                remote.update(version=version, interval_ms=interval_ms)
                self.assertFalse(node.fetch_config())
            status = 503
            self.assertFalse(node.fetch_config())
            recovered = self.node(port)
            self.assertEqual(encoded_json(recovered.state['pending']), message)
            self.assertEqual((recovered.state['config_version'], recovered.state['interval_ms']), (4, 2000))

    def test_cadence_and_control_during_post_independent_between_three_nodes(self):
        # La primera respuesta POST espera a que otro hilo GET observe el cambio.
        changed = threading.Event()
        observed = threading.Event()
        arrivals = {node_config(i)['node_id']: [] for i in range(1, 4)}
        polls = {key: [] for key in arrivals}
        ids = {value: node_config(i)['node_id'] for i, value in enumerate(TOKENS.values(), 1)}

        def dispatch(method, _, headers, raw):
            ident = ids[headers['Authorization'].split()[-1]]
            if method == 'GET':
                polls[ident].append(time.monotonic())
                modify = ident == 'virtual-test-1' and changed.is_set()
                if modify:
                    observed.set()
                return 200, envelope(dict(node_id=ident, version=int(modify), interval_ms=1000 if modify else 2000)), {}
            message = json.loads(raw)
            arrivals[ident].append((time.monotonic(), message))
            if ident == 'virtual-test-1' and message['seq'] == 2:
                changed.set()
                if not observed.wait(0.8):
                    return 503, {}, {}
            return 201, ack(raw), {}

        with server(dispatch) as port:
            config = self.config(port, nodes=[node_config(i, 2000) for i in range(1, 4)], timeout_s=1.0)
            self.cli(config, self.directory / 'runtime', '--initialize', '--duration', '5.4')
        self.assertTrue(observed.is_set())
        self.assertLess(max(items[0][0] for items in arrivals.values()) - min(items[0][0] for items in arrivals.values()), 0.5)
        for ident, data in arrivals.items():
            expected = 5 if ident == 'virtual-test-1' else 3
            self.assertEqual([msg['seq'] for _, msg in data], list(range(1, expected + 1)))
            self.assertTrue(all(msg['node_id'] == ident and msg['rssi'] is None and msg['timestamp'] is None
                                and msg['extensions']['pir_source'] == 'virtual' for _, msg in data))
            effective = [msg['extensions']['interval_ms'] for _, msg in data]
            self.assertEqual(effective, [2000, 2000, 1000, 1000, 1000] if expected == 5 else [2000] * 3)
            gaps = [right[0] - left[0] for left, right in zip(data, data[1:])]
            self.assertAlmostEqual(gaps[0], 2.0, delta=0.3)
            self.assertAlmostEqual(statistics.median(gaps[1:]), 1.0 if expected == 5 else 2.0, delta=0.3)
            self.assertGreater(len(polls[ident]), expected * 3)
            print(f'CADENCIA {ident}: {[round(gap, 3) for gap in gaps]} s, GET={len(polls[ident])}')

    def test_kill_recovery_lost_ack_and_exclusive_directory(self):
        received = threading.Event()
        release = threading.Event()
        posts = []

        def dispatch(method, _, __, raw):
            if method == 'GET':
                return 503, {}, {}
            posts.append(raw)
            if len(posts) == 1:
                received.set()
                release.wait(5)
                return 201, ack(raw), {}
            return 200 if json.loads(raw)['seq'] == 1 else 201, ack(raw), {}

        with server(dispatch) as port:
            config = self.config(port, nodes=[node_config()], timeout_s=2.0)
            state = self.directory / 'state'
            process = subprocess.Popen(command(config, state, '--initialize', '--duration', '0', '--latency-log'),
                                       env=env(), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            try:
                self.assertTrue(received.wait(4))
                contender = self.cli(config, state, '--duration', '0.1', code=2)
                self.assertIn(b'ocupado', contender.stderr)
            finally:
                process.kill()
                process.communicate(timeout=5)
                release.set()
            self.assertEqual(read_json(state / 'virtual-test-1.json')['pending'], json.loads(posts[0]))
            self.cli(config, state, '--duration', '1.25', '--latency-log')
        self.assertEqual(posts[0], posts[1])
        self.assertEqual([json.loads(raw)['seq'] for raw in posts], [1, 1, 2])
        summary = read_json(state / '.summary.json')['nodes'][0]
        self.assertEqual((summary['generated'], summary['attempts'], summary['retries'], summary['ack_200']), (2, 3, 1, 1))
        rows = [json.loads(line) for log in state.glob('latency-*.jsonl') for line in log.read_bytes().splitlines()]
        self.assertEqual({(row['seq'], row['attempt'], row['result']) for row in rows},
                         {(1, 2, 'accepted_duplicate'), (2, 1, 'accepted_new')})

    def test_longer_interval_postpones_the_next_original(self):
        first = threading.Event()
        posts = []

        def dispatch(method, _, __, raw):
            if method == 'GET':
                change = first.is_set()
                return 200, envelope(dict(node_id=node_config()['node_id'], version=int(change),
                                          interval_ms=2000 if change else 1000)), {}
            posts.append((time.monotonic(), json.loads(raw)))
            first.set()
            return 201, ack(raw), {}

        with server(dispatch) as port:
            config = self.config(port, nodes=[node_config()])
            self.cli(config, self.directory / 'state', '--initialize', '--duration', '2.6')
        self.assertEqual([(msg['seq'], msg['extensions']['interval_ms']) for _, msg in posts], [(1, 1000), (2, 2000)])
        self.assertAlmostEqual(posts[1][0] - posts[0][0], 2.0, delta=0.3)

    def test_validates_state_and_fails_closed_if_a_file_is_missing(self):
        with server(lambda *_: (503, {}, {})) as port:
            config = self.config(port, nodes=[node_config()])
            path = self.directory / 'virtual-test-1.json'
            node = self.node(port)
            node.generate_pending()
            good = read_json(path)
            for invalid in [dict(good, next_seq=1), dict(good, generated=True), dict(good, interval_ms=0),
                            dict(good, node_id='wrong'),
                            dict(good, pending=dict(good['pending'], seq=True)),
                            dict(good, pending=dict(good['pending'], node_id='wrong')),
                            {key: value for key, value in good.items() if key != 'pending'}]:
                with self.subTest(invalid=invalid):
                    save_atomic(path, invalid)
                    before = path.read_bytes()
                    with self.assertRaises(ValueError):
                        self.node(port)
                    self.assertEqual(path.read_bytes(), before)
            fresh = self.directory / 'fresh'
            self.cli(config, fresh, '--duration', '0.01', code=2)
            self.cli(config, fresh, '--initialize', '--duration', '0.05')
            (fresh / path.name).unlink()
            self.cli(config, fresh, '--duration', '0.01', code=2)
            self.assertFalse((fresh / path.name).exists())

    def test_legacy_state_preserves_exact_pending(self):
        node = self.node(1)
        message = node.generate_pending()
        keys = {'next_seq', 'config_version', 'interval_ms', 'pending',
                'accepted', 'duplicates', 'rejected', 'generated', 'retry_count'}
        save_atomic(node.state_file, {key: node.state[key] for key in keys})
        restored = self.node(1)
        self.assertEqual(encoded_json(restored.state['pending']), encoded_json(message))
        self.assertEqual(restored.state['next_seq'], 2)

    def test_invalid_urls_parameters_and_credentials(self):
        for url in ('http://example.test:80', 'http://127.0.0.1:80@remote.test',
                    'http://localhost:80/other', 'https://user@telemetry.lab.test',
                    'https://telemetry.lab.test?empty', 'https://telemetry.lab.test#',
                    'https://telemetry.lab.test:0', 'https://[::1]extra', 'http://127.1', 'http://[::2]',
                    ' https://telemetry.lab.test', 'https://telemetry.lab.test\\other'):
            with self.subTest(url=url), self.assertRaises(ValueError):
                EdgeClient(url)
        self.assertTrue(EdgeClient('http://[::1]:8888').loopback)
        self.assertEqual(EdgeClient('http://localhost:8888').destination, '127.0.0.1')
        for kw in (dict(node_id='../x'), dict(node_id='NUL'), dict(node_id='esp32-02'),
                   dict(token_env='NOT VALID'), dict(initial_interval_ms='5000'), dict(pattern='unknown')):
            with self.subTest(cfg=kw), self.assertRaises(ValueError):
                VirtualNode(dict(node_config(), **kw), {'edge_url': 'http://127.0.0.1'}, self.directory)
        with patch.dict(os.environ, {'SIM_TEST_1': 'with\r\nnew-header'}), self.assertRaises(ValueError):
            self.node(1)
        for options in (dict(timeout_s=float('nan')), dict(config_poll_seconds=-1), dict(seed=True)):
            with self.subTest(options=options), self.assertRaises(ValueError):
                VirtualNode(node_config(), dict(edge_url='http://127.0.0.1', **options), self.directory)

    def test_redirects_never_contact_target_and_environment_proxy_is_ignored(self):
        target_hits = []

        def target(*args):
            target_hits.append(args)
            return 201, {}, {}

        with server(target) as dest:
            redirect = dict(Location=f'http://127.0.0.1:{dest}/unexpected')
            for code in (301, 302, 303, 307, 308):
                with server(lambda *_: (code, {}, redirect)) as port:
                    client = EdgeClient(f'http://localhost:{port}')
                    with patch.dict(os.environ, {'HTTP_PROXY': f'http://127.0.0.1:{dest}', 'NO_PROXY': ''}):
                        for verb in ('GET', 'POST'):
                            status, _, _ = client.request(verb, '/api/v1/telemetry', TOKENS['SIM_TEST_1'])
                            self.assertEqual(status, code)
        self.assertEqual(target_hits, [])

    def test_https_trust_chain_expiry_and_hostname(self):
        ca = make_ca(self.directory)
        wrong_ca = make_ca(self.directory, 'other-ca')
        valid = make_leaf(self.directory, 'valid')
        expired = make_leaf(self.directory, 'expired', expired=True)
        wrong_name = make_leaf(self.directory, 'wrong-name', name='other.lab.test')
        hosts = []

        def dispatch(method, _, headers, raw):
            if method == 'GET':
                return 503, {}, {}
            hosts.append(headers['Host'])
            return 201, ack(raw), {}

        for cert, trust, accepted in [(valid, ca, True), (valid, wrong_ca, False),
                                      (expired, ca, False), (wrong_name, ca, False)]:
            with self.subTest(cert=cert[0].name, trust=trust.name), server(dispatch, tls_context(*cert)) as port:
                config = self.config(port, nodes=[node_config()], edge_url=f'https://telemetry.lab.test:{port}',
                                     ca_file=trust.name, connect_ip='127.0.0.1')
                state = self.directory / f'state-{port}'
                self.cli(config, state, '--initialize', '--duration', '0.7', '--latency-log', code=0 if accepted else 1)
                rows = [json.loads(row) for row in next(state.glob('latency-*.jsonl')).read_bytes().splitlines()]
                self.assertEqual(len(rows), 1)
                self.assertEqual((rows[0]['tls'], rows[0]['http_status'], rows[0]['result']),
                                 (True, 201, 'accepted_new') if accepted else (True, None, 'tls_verification'))
                if accepted:
                    self.assertEqual(hosts, [f'telemetry.lab.test:{port}'])
        self.assertEqual(len(hosts), 1)

    def test_experiment_hash_matches_actual_originals_in_independent_runs(self):
        digests = []
        for run in range(2):
            originals = {}
            queries = []

            def dispatch(method, path, _, raw):
                if method == 'GET':
                    queries.append(path)
                    return 503, {}, {}
                message = json.loads(raw)
                key = message['node_id'], message['seq']
                status = 200 if key in originals else 201
                originals[key] = raw
                return status, ack(raw), {}

            with server(dispatch) as port:
                order = (1, 2, 3) if run == 0 else (3, 2, 1)
                nodes = [node_config(i) for i in order]
                config = self.config(port, samples=3, nodes=nodes)
                state = self.directory / f'run-{run}'
                self.cli(config, state, '--initialize', '--duration', '0', '--latency-log')
                summary = read_json(state / '.summary.json')
                self.assertTrue(summary['complete'])
                self.assertEqual(len(originals), 9)
                measured = hashlib.sha256(b''.join(originals[key] + b'\n' for key in sorted(originals))).hexdigest()
                self.assertEqual(summary['experiment']['sha256'], measured)
                for node in summary['nodes']:
                    self.assertEqual((node['generated'], node['attempts'], node['ack_201'], node['pending_seq']), (3, 3, 3, None))
                self.cli(config, state, '--duration', '0')
                self.assertEqual(read_json(state / '.summary.json'), summary)
                self.cli(config, state, '--initialize', code=2)
                digests.append(measured)
                self.assertEqual(queries, [])
        self.assertEqual(digests[0], digests[1])
        print(f'EXPERIMENTO: 9 originales por corrida, SHA-256={digests[0]}')
