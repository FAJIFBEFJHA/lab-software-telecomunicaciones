#!/usr/bin/env python3
"""Servidor Edge simulado SOLO para loopback; sin acceso LAN ni persistencia de produccion."""
import argparse
import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

NODES = ['virtual-01', 'virtual-02', 'virtual-03']


class MockState:
    def __init__(self, env=None):
        env = dict(os.environ if env is None else env)
        self.tokens = {}
        for i, node in enumerate(NODES, 1):
            token = env.get(f'SIM_TOKEN_VIRTUAL_{i:02d}')
            if not token:
                raise ValueError(f'Falta SIM_TOKEN_VIRTUAL_{i:02d}. Revise README.')
            if token in self.tokens:
                raise ValueError('Los tokens de los nodos deben ser diferentes')
            self.tokens[token] = node
        self.config = {n: {'node_id': n, 'version': 0, 'interval_ms': 5000} for n in NODES}
        self.messages = {}
        self.requests = {n: 0 for n in NODES}
        self.accepted = {n: 0 for n in NODES}
        self.duplicates = {n: 0 for n in NODES}
        self.conflicts = {n: 0 for n in NODES}
        self.faults = {}
        self.lock = threading.Lock()


def response(ok, data=None, err=None):
    out = {'ok': bool(ok), 'meta': {'api_version': 'v1'}}
    if data is not None:
        out['data'] = data
    if err:
        out['error'] = {'code': err}
    return out


class Handler(BaseHTTPRequestHandler):
    server_version = 'MockEdgeLab3/1.0'
    def log_message(self, fmt, *args):
        print(f'[MOCK] {self.address_string()} {fmt % args}', flush=True)

    def output(self, code, obj):
        raw = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        try:
            self.send_response(code)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
        except (BrokenPipeError, ConnectionResetError):
            pass  # Simula cliente que dejo de esperar; registro ya aceptado si correspondia

    def identify(self):
        hdr = self.headers.get('Authorization', '')
        if not hdr.startswith('Bearer '):
            return None
        return self.server.state.tokens.get(hdr[7:])

    def body(self):
        try:
            n = int(self.headers.get('Content-Length', '0'))
            if not (0 < n <= 16384):
                return None
            return json.loads(self.rfile.read(n))
        except (ValueError, TypeError, UnicodeError):
            return None

    def do_GET(self):
        path = urlsplit(self.path).path
        state = self.server.state
        if path == '/__test/stats':
            with state.lock:
                result = {'requests': state.requests.copy(), 'accepted': state.accepted.copy(),
                          'duplicates': state.duplicates.copy(), 'conflicts': state.conflicts.copy(),
                          'total_unique': len(state.messages),
                          'configs': {k: dict(v) for k, v in state.config.items()},
                          'sequences': {n: sorted(s for (ident, s) in state.messages if ident == n) for n in NODES}}
            return self.output(200, {'test_only': True, 'stats': result})
        if path != '/api/v1/device/config':
            return self.output(404, response(False, err='NOT_FOUND'))
        node = self.identify()
        if node is None:
            return self.output(401, response(False, err='UNAUTHORIZED'))
        with state.lock:
            cfg_fault = state.faults.pop(('config_503_once', node, None), False)
            config = dict(state.config[node])
        if cfg_fault:
            return self.output(503, response(False, err='CONFIG_UNAVAILABLE'))
        return self.output(200, response(True, data=config))

    def do_POST(self):
        path = urlsplit(self.path).path
        state = self.server.state
        if path == '/__test/config':
            payload = self.body()
            if not isinstance(payload, dict):
                return self.output(400, {'error': 'Invalid JSON'})
            node, interval = payload.get('node_id'), payload.get('interval_ms')
            if node not in state.config or type(interval) is not int or not (1000 <= interval <= 60000):
                return self.output(422, {'error': 'Invalid node/interval'})
            with state.lock:
                cfg = state.config[node]
                if cfg['interval_ms'] != interval:
                    cfg['version'] += 1
                    cfg['interval_ms'] = interval
                result = dict(cfg)
            return self.output(200, {'test_only': True, 'config': result})
        if path == '/__test/fault':
            payload = self.body()
            if not isinstance(payload, dict):
                return self.output(400, {'error': 'Invalid JSON'})
            mode, node, seq = payload.get('mode'), payload.get('node_id'), payload.get('seq')
            if node not in state.config or mode not in ('telemetry_503_once', 'telemetry_ack_timeout_once', 'config_503_once'):
                return self.output(422, {'error': 'Invalid fault'})
            if mode == 'config_503_once':
                seq = None
            elif type(seq) is not int:
                return self.output(422, {'error': 'Invalid seq'})
            with state.lock:
                state.faults[(mode, node, seq)] = True
            return self.output(200, {'test_only': True, 'armed': {'mode': mode, 'node_id': node, 'seq': seq}})
        if path != '/api/v1/telemetry':
            return self.output(404, response(False, err='NOT_FOUND'))
        node = self.identify()
        if node is None:
            return self.output(401, response(False, err='UNAUTHORIZED'))
        payload = self.body()
        if not isinstance(payload, dict):
            return self.output(400, response(False, err='INVALID_JSON'))
        if payload.get('node_id') != node:
            return self.output(403, response(False, err='IDENTITY_FORBIDDEN'))
        required = {'node_id','seq','timestamp','value','rssi'}
        accepted_keys = required | {'extensions'}
        ext = payload.get('extensions', {})
        if (set(payload) - accepted_keys or not required.issubset(payload) or
            type(payload['seq']) is not int or not 0 <= payload['seq'] <= 9007199254740991 or
            type(payload['value']) is not int or payload['value'] not in (0,1) or
            payload['timestamp'] is not None and type(payload['timestamp']) is not int or
            payload['rssi'] is not None and (type(payload['rssi']) is not int or not -127 <= payload['rssi'] <= 0) or
            not isinstance(ext, dict) or ext.get('pir_simulated') is not True or
            ext.get('pir_source') != 'virtual' or type(ext.get('config_version')) is not int or
            type(ext.get('interval_ms')) is not int):
            return self.output(422, response(False, err='INVALID_CONTRACT'))
        key = (node, payload['seq'])
        with state.lock:
            state.requests[node] += 1
            fail = state.faults.pop(('telemetry_503_once', node, payload['seq']), False)
            ack_loss = state.faults.pop(('telemetry_ack_timeout_once', node, payload['seq']), False)
            old = state.messages.get(key)
            if fail:
                pass
            elif old is not None:
                if old == payload:
                    state.duplicates[node] += 1
                else:
                    state.conflicts[node] += 1
            else:
                state.messages[key] = payload
                state.accepted[node] += 1
        if fail:
            return self.output(503, response(False, err='TEMP_UNAVAILABLE'))
        if old is not None and old != payload:
            return self.output(409, response(False, err='CONFLICT'))
        status = 200 if old is not None else 201
        if ack_loss:
            time.sleep(1.5)
        return self.output(status, response(True, data={'node_id': node, 'seq': payload['seq'], 'state': 'queued'}))


def start_server(host, port, state):
    server = ThreadingHTTPServer((host, port), Handler)
    server.state = state
    server.daemon_threads = True
    return server


def main():
    p = argparse.ArgumentParser(description='Servidor SOLO LOCAL para pruebas sin Edge real')
    p.add_argument('--port', type=int, default=18083)
    args = p.parse_args()
    state = MockState()
    server = start_server('127.0.0.1', args.port, state)
    print(f'MOCK EDGE listo: http://127.0.0.1:{args.port} (SOLO loopback)', flush=True)
    print('Control pruebas: POST /__test/config y /__test/fault; GET /__test/stats', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == '__main__':
    main()
