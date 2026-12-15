"""Pruebas aisladas sin Edge real, MariaDB ni dependencias externas."""
import os
import sys
import json
import tempfile
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from simulator import VirtualNode, http_json
from mock_edge import MockState, start_server


class SimulatorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.env = {'SIM_TOKEN_VIRTUAL_01': 'demo_local_01',
                   'SIM_TOKEN_VIRTUAL_02': 'demo_local_02',
                   'SIM_TOKEN_VIRTUAL_03': 'demo_local_03'}
        cls.state = MockState(cls.env)
        cls.server = start_server('127.0.0.1', 0, cls.state)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.before = dict(os.environ)
        os.environ.update(cls.env)

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(3)
        os.environ.clear()
        os.environ.update(cls.before)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        with self.state.lock:
            self.state.messages.clear()
            self.state.requests = {n: 0 for n in self.state.requests}
            self.state.accepted = {n: 0 for n in self.state.accepted}
            self.state.duplicates = {n: 0 for n in self.state.duplicates}
            self.state.conflicts = {n: 0 for n in self.state.conflicts}
            self.state.config = {n: {'node_id': n, 'version': 0, 'interval_ms': 5000} for n in self.state.config}
            self.state.faults.clear()
        self.common = {'edge_url': f'http://127.0.0.1:{self.port}', 'timeout_s':0.25, 'config_poll_seconds':0.2, 'seed':2026}

    def tearDown(self):
        self.temp.cleanup()

    def node(self, n=1):
        cfg = {'node_id': f'virtual-{n:02d}', 'token_env': f'SIM_TOKEN_VIRTUAL_{n:02d}', 'initial_interval_ms':5000, 'pattern':'alternate'}
        return VirtualNode(cfg, self.common, self.temp.name, n)

    def test_three_independent_ids_and_sequences(self):
        nodes=[self.node(i) for i in range(1,4)]
        self.assertEqual([node.generate_pending()['seq'] for node in nodes], [1,1,1])
        self.assertTrue(all(node.send_pending() == 'accepted' for node in nodes))
        self.assertEqual(len(self.state.messages),3)

    def test_correct_v1_provenance_and_numeric_value(self):
        node=self.node()
        payload=node.generate_pending()
        self.assertIsNone(payload['rssi'])
        self.assertEqual(payload['extensions']['pir_source'], 'virtual')
        self.assertIs(payload['extensions']['pir_simulated'],True)
        self.assertIn(payload['value'], (0,1))
        self.assertEqual(node.send_pending(),'accepted')

    def test_503_keeps_identical_pending_and_retries(self):
        node=self.node()
        payload=node.generate_pending()
        with self.state.lock:
            self.state.faults[('telemetry_503_once',node.node_id,1)] = True
        self.assertEqual(node.send_pending(),'retry')
        self.assertEqual(node.state['pending'],payload)
        self.assertEqual(node.send_pending(),'accepted')
        self.assertEqual(self.state.messages[(node.node_id,1)],payload)

    def test_ack_timeout_recovered_as_duplicate_200(self):
        node=self.node()
        original=node.generate_pending()
        with self.state.lock:
            self.state.faults[('telemetry_ack_timeout_once',node.node_id,1)] = True
        self.assertEqual(node.send_pending(),'retry')
        self.assertEqual(node.state['pending'],original)
        self.assertEqual(node.send_pending(),'accepted')
        self.assertEqual(self.state.duplicates[node.node_id],1)
        self.assertEqual(len(self.state.messages),1)

    def test_conflict_409_is_terminal(self):
        node=self.node()
        original=node.generate_pending()
        self.assertEqual(node.send_pending(),'accepted')
        node.state['pending'] = dict(original, value=1-original['value'])
        node._persist()
        self.assertEqual(node.send_pending(),'rejected')
        self.assertIsNone(node.state['pending'])
        self.assertEqual(self.state.conflicts[node.node_id],1)

    def test_config_change_only_one_node_and_report_next_new(self):
        a,b=self.node(1),self.node(2)
        self.assertTrue(a.fetch_config())
        self.assertTrue(b.fetch_config())
        with self.state.lock:
            self.state.config['virtual-01']={'node_id':'virtual-01','version':1,'interval_ms':1000}
        self.assertTrue(a.fetch_config())
        self.assertTrue(b.fetch_config())
        self.assertEqual(a.state['interval_ms'],1000)
        self.assertEqual(b.state['interval_ms'],5000)
        p1=a.generate_pending()
        p2=b.generate_pending()
        self.assertEqual(p1['extensions']['config_version'],1)
        self.assertEqual(p2['extensions']['config_version'],0)

    def test_old_version_and_config_failure_do_not_downgrade(self):
        n=self.node()
        with self.state.lock:
            self.state.config[n.node_id]={'node_id':n.node_id,'version':2,'interval_ms':2000}
        n.fetch_config()
        with self.state.lock:
            self.state.config[n.node_id]={'node_id':n.node_id,'version':1,'interval_ms':5000}
        self.assertFalse(n.fetch_config())
        self.assertEqual(n.state['interval_ms'],2000)
        with self.state.lock:
            self.state.faults[('config_503_once',n.node_id,None)]=True
        self.assertFalse(n.fetch_config())
        self.assertEqual(n.state['config_version'],2)

    def test_restart_preserves_pending_and_config(self):
        n=self.node()
        with self.state.lock:
            self.state.config[n.node_id]={'node_id':n.node_id,'version':3,'interval_ms':1000}
        n.fetch_config()
        payload=n.generate_pending()
        another=self.node()
        self.assertEqual(another.state['pending'],payload)
        self.assertEqual(another.state['config_version'],3)
        self.assertEqual(another.send_pending(),'accepted')
        self.assertEqual(another.generate_pending()['seq'],2)


if __name__ == '__main__':
    unittest.main()
