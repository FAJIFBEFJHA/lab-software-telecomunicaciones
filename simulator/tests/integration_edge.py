"""Contraste opcional con un Edge.Api.dll publicado, Kestrel y SQLite efímeros."""
import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time

from fixtures import TOKENS, command, env, envelope, make_ca, make_leaf, node_config, openssl, server

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from edge_http import EdgeClient
from local_state import read_json, save_atomic
from simulator import v1_data


def wait_until(predicate, seconds):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(0.05)
    raise AssertionError('No se alcanzó la condición de preintegración')


def lookup(database):
    if not database.exists():
        return []
    with closing(sqlite3.connect(database.as_uri() + '?mode=ro', uri=True)) as conn:
        return conn.execute('SELECT node_id, seq, payload, status FROM telemetry_messages ORDER BY node_id, seq').fetchall()


def exercise(directory, edge_dll):
    with socket.socket() as reservation:
        reservation.bind(('127.0.0.1', 0))
        port = reservation.getsockname()[1]
    ca = make_ca(directory)
    cert, key = make_leaf(directory, 'edge')
    openssl(directory, 'pkcs12', '-export', '-in', cert.name, '-inkey', key.name,
            '-out', 'edge.pfx', '-passout', 'pass:fixture')
    database = directory / 'edge.sqlite'
    state = directory / 'producer'
    config = directory / 'producer.json'
    nodes = [node_config(i, interval_ms=2000) for i in range(1, 4)]
    origin = f'https://telemetry.lab.test:{port}'
    save_atomic(config, {'common': {'edge_url': origin, 'ca_file': ca.name, 'connect_ip': '127.0.0.1',
                                   'timeout_s': 1, 'config_poll_seconds': 0.15}, 'nodes': nodes})
    identities = {TOKENS[node['token_env']]: node['node_id'] for node in nodes}
    versions = dict.fromkeys(identities.values(), (1, 2000))
    hits = []

    def backend(method, path, headers, _):
        node_id = identities.get(headers.get('Authorization', '').removeprefix('Bearer '))
        hits.append((method, path, node_id))
        if method == 'GET' and path == '/api/v1/device/config' and node_id is not None:
            version, interval = versions[node_id]
            return 200, envelope(dict(node_id=node_id, version=version, interval_ms=interval)), {}
        return 403, {}, {}

    with server(backend) as backend_port, (directory / 'edge.log').open('w+', encoding='utf-8') as edge_log:
        prefix = ('EDGE__', 'ASPNETCORE_', 'DOTNET_', 'KESTREL__', 'LOGGING__', 'CONNECTIONSTRINGS__')
        edge_env = {key: value for key, value in os.environ.items() if not key.upper().startswith(prefix)}
        edge_env.update({'ASPNETCORE_URLS': f'https://127.0.0.1:{port}', 'DOTNET_ENVIRONMENT': 'Production',
                         'Kestrel__Certificates__Default__Path': str(directory / 'edge.pfx'),
                         'Kestrel__Certificates__Default__Password': 'fixture', 'Edge__DatabasePath': str(database),
                         'Edge__Delivery__Enabled': 'false',
                         'Edge__Delivery__BackendUrl': f'http://127.0.0.1:{backend_port}',
                         'Edge__ConfigurationSync__Enabled': 'true', 'Edge__ConfigurationSync__PollMilliseconds': '100'})
        edge_env.update({f'Edge__Nodes__{node_id}': token for token, node_id in identities.items()})
        edge = subprocess.Popen(['dotnet', str(edge_dll)], cwd=directory, env=edge_env,
                                stdout=edge_log, stderr=subprocess.STDOUT)
        try:
            client = EdgeClient(origin, ca_file=ca, connect_ip='127.0.0.1')

            def ready():
                if edge.poll() is not None:
                    raise RuntimeError(f'Edge salió con código {edge.returncode}')
                for token, node_id in identities.items():
                    status, body, _ = client.request('GET', '/api/v1/device/config', token, timeout=0.5)
                    if status != 200 or v1_data(body) != dict(node_id=node_id, version=1, interval_ms=2000):
                        return False
                return True

            wait_until(ready, 12)
            with subprocess.Popen(command(config, state, '--initialize', '--duration', '4.5', '--latency-log'),
                                  cwd=directory, env=env(), stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as producer:
                try:
                    wait_until(lambda: len(lookup(database)) >= 3, 4)
                    versions[nodes[0]['node_id']] = (2, 1000)
                    output, _ = producer.communicate(timeout=10)
                    assert producer.returncode == 0, output.decode(errors='replace')
                finally:
                    if producer.poll() is None:
                        producer.kill()
                        producer.communicate()
            rows = lookup(database)
            assert len(rows) >= 9 and all(row[3] == 'Pending' for row in rows), rows
            for i, node in enumerate(nodes):
                node_id = node['node_id']
                messages = [json.loads(raw) for ident, _, raw, _ in rows if ident == node_id]
                assert [msg['seq'] for msg in messages] == list(range(1, len(messages) + 1))
                assert messages[0]['extensions']['config_version'] == 1
                reported = [(msg['extensions']['config_version'], msg['extensions']['interval_ms']) for msg in messages]
                assert reported[-1] == ((2, 1000) if i == 0 else (1, 2000)), reported
                status, body, _ = client.request('POST', '/api/v1/telemetry', TOKENS[node['token_env']], messages[0])
                data = v1_data(body)
                assert status == 200 and data and data['node_id'] == node_id and data['seq'] == 1, (status, data)
                print(f'EDGE HTTPS {node_id}: {len(messages)} acuses 201, reporte {reported}, repetición idempotente 200')
            assert lookup(database) == rows
            assert hits and all(method == 'GET' and node_id for method, _, node_id in hits)
            latency = [json.loads(line) for line in next(state.glob('latency-*.jsonl')).read_bytes().splitlines()]
            assert len(latency) == len(rows) and all(row['tls'] and row['result'] == 'accepted_new' for row in latency)
            assert sum(node['ack_201'] for node in read_json(state / '.summary.json')['nodes']) == len(rows)
            print(f'EDGE SQLite: {len(rows)} originales en cola; 3 duplicados preservan las filas; backend ficticio, {len(hits)} GET')
        except Exception:
            edge_log.seek(0)
            print(edge_log.read()[-6000:], file=sys.stderr)
            raise
        finally:
            if edge.poll() is None:
                edge.terminate()
                try:
                    edge.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    edge.kill()
                    edge.wait()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('edge_dll', type=Path)
    dll = parser.parse_args().edge_dll.resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix='lab3-edge-sim-') as temp:
        exercise(Path(temp), dll)
