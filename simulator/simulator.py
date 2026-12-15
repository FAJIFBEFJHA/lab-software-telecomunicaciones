#!/usr/bin/env python3
"""Simulador de nodos IoT virtuales HTTP/HTTPS (Lab 3, Issue #3).
Solo usa bibliotecas estandar de Python. Ningun token se escribe en el payload.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import signal
import threading
import time
from datetime import datetime, timezone
from urllib import request, error

MAX_SEQ = 9007199254740991
RETRYABLE = {408, 429, 500, 502, 503, 504}


def log(node, message):
    stamp = datetime.now(timezone.utc).strftime('%H:%M:%S')
    print(f'[{stamp} UTC] [{node}] {message}', flush=True)


def read_json(path):
    return json.loads(Path(path).read_text(encoding='utf-8'))


def save_atomic(path, data):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + '.tmp')
    with tmp.open('w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=2, sort_keys=True)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def http_json(method, url, token, body=None, timeout=2):
    payload = None if body is None else json.dumps(body, separators=(',', ':'), sort_keys=True).encode('utf-8')
    headers = {'Authorization': f'Bearer {token}', 'Accept': 'application/json'}
    if payload is not None:
        headers['Content-Type'] = 'application/json'
    req = request.Request(url, data=payload, headers=headers, method=method)
    try:
        with request.urlopen(req, timeout=timeout) as response:
            raw = response.read(16385)
            return response.status, json.loads(raw.decode('utf-8'))
    except error.HTTPError as exc:
        try:
            data = json.loads(exc.read(16385).decode('utf-8'))
        except (ValueError, UnicodeError):
            data = None
        return exc.code, data
    except (error.URLError, TimeoutError, ConnectionError, OSError) as exc:
        return None, {'connection_error': type(exc).__name__}
    except (ValueError, UnicodeError):
        return None, {'connection_error': 'invalid_json_response'}


def deterministic_value(node_id, seq, seed, pattern):
    if pattern == 'alternate':
        return seq % 2
    signature = f'{seed}|{node_id}|{seq}'.encode('utf-8')
    return hashlib.sha256(signature).digest()[0] % 2


class VirtualNode:
    def __init__(self, node_config, common, state_dir, index=0):
        self.node_id = node_config['node_id']
        self.token_env = node_config['token_env']
        self.token = os.getenv(self.token_env)
        if not self.token:
            raise ValueError(f'Falta variable de entorno {self.token_env} para {self.node_id}')
        self.base_url = common['edge_url'].rstrip('/')
        if not (self.base_url.startswith('https://') or self.base_url.startswith('http://127.0.0.1:') or self.base_url.startswith('http://localhost:')):
            raise ValueError('HTTP sin TLS solo permitido en localhost/127.0.0.1. Use HTTPS para red.')
        self.timeout_s = float(common.get('timeout_s', 1.0))
        self.poll_s = float(common.get('config_poll_seconds', 2.0))
        self.pattern = node_config.get('pattern', 'alternate')
        if self.pattern not in ('alternate', 'seeded'):
            raise ValueError('pattern debe ser alternate o seeded')
        self.seed = int(common.get('seed', 2026))  # Estable aun si cambia el orden de nodos
        self.state_file = Path(state_dir) / f'{self.node_id}.json'
        initial_interval = int(node_config.get('initial_interval_ms', 5000))
        if not 1000 <= initial_interval <= 60000:
            raise ValueError('initial_interval_ms debe estar entre 1000 y 60000')
        self.state = {'next_seq': 1, 'config_version': 0, 'interval_ms': initial_interval,
                      'pending': None, 'accepted': 0, 'duplicates': 0, 'rejected': 0,
                      'generated': 0, 'retry_count': 0}
        if self.state_file.exists():
            old = read_json(self.state_file)
            for key in self.state:
                if key in old:
                    self.state[key] = old[key]
        self._persist()

    def _persist(self):
        save_atomic(self.state_file, self.state)

    def fetch_config(self):
        status, response = http_json('GET', self.base_url + '/api/v1/device/config',
                                     self.token, timeout=self.timeout_s)
        if status != 200 or not isinstance(response, dict) or response.get('ok') is not True:
            log(self.node_id, f'CONFIG sin actualizar: HTTP {status or "SIN CONEXION"}; se conserva ultima valida')
            return False
        data = response.get('data')
        if (not isinstance(data, dict) or data.get('node_id') != self.node_id or
            type(data.get('version')) is not int or type(data.get('interval_ms')) is not int or
            not (0 <= data['version'] <= MAX_SEQ) or not (1000 <= data['interval_ms'] <= 60000) or
            not isinstance(response.get('meta'), dict) or response['meta'].get('api_version') != 'v1'):
            log(self.node_id, 'CONFIG invalida ignorada; se conserva ultima valida')
            return False
        new_v, new_ms = data['version'], data['interval_ms']
        old_v, old_ms = self.state['config_version'], self.state['interval_ms']
        if new_v < old_v:
            log(self.node_id, f'CONFIG version antigua v{new_v} ignorada; mantenida v{old_v}')
            return False
        if new_v == old_v and new_ms != old_ms:
            log(self.node_id, 'CONFIG version igual con intervalo distinto: conflicto ignorado')
            return False
        if new_v > old_v:
            self.state['config_version'] = new_v
            self.state['interval_ms'] = new_ms
            self._persist()  # Solo se reporta version despues de aplicarla localmente
            log(self.node_id, f'CONFIG APLICADA: v{new_v}, intervalo={new_ms} ms')
        return True

    def generate_pending(self):
        if self.state['pending'] is not None:
            return self.state['pending']
        seq = self.state['next_seq']
        if seq > MAX_SEQ:
            raise RuntimeError('Se agoto rango seguro de seq')
        message = {'node_id': self.node_id, 'seq': seq, 'timestamp': None,
                   'value': deterministic_value(self.node_id, seq, self.seed, self.pattern),
                   'rssi': None,
                   'extensions': {'pir_simulated': True, 'pir_source': 'virtual',
                                  'config_version': self.state['config_version'],
                                  'interval_ms': self.state['interval_ms']}}
        self.state['pending'] = message
        self.state['next_seq'] += 1
        self.state['generated'] += 1
        self._persist()
        log(self.node_id, f'GENERADO seq={seq}, value={message["value"]}, v={message["extensions"]["config_version"]}')
        return message

    def send_pending(self):
        message = self.state['pending']
        if message is None:
            return 'nothing'
        status, response = http_json('POST', self.base_url + '/api/v1/telemetry',
                                     self.token, message, timeout=self.timeout_s)
        data = response.get('data') if isinstance(response, dict) else None
        valid_ack = (status in (200, 201) and isinstance(response, dict) and response.get('ok') is True and
                     isinstance(data, dict) and data.get('node_id') == self.node_id and
                     type(data.get('seq')) is int and data['seq'] == message['seq'] and
                     isinstance(response.get('meta'), dict) and response['meta'].get('api_version') == 'v1')
        if valid_ack:
            if status == 201:
                self.state['accepted'] += 1
            else:
                self.state['duplicates'] += 1
            self.state['pending'] = None
            self._persist()
            log(self.node_id, f'ACUSE HTTP {status} seq={message["seq"]} (no equivale a MariaDB)')
            return 'accepted'
        if status is None or status in RETRYABLE or (status in (200, 201) and not valid_ack):
            self.state['retry_count'] += 1
            self._persist()   # PENDIENTE ORIGINAL INTACTO
            log(self.node_id, f'TRANSITORIO HTTP {status or "SIN CONEXION"}, seq={message["seq"]}; mismo JSON pendiente')
            return 'retry'
        self.state['rejected'] += 1
        self.state['pending'] = None
        self._persist()
        log(self.node_id, f'ERROR PERMANENTE HTTP {status}, seq={message["seq"]}; NO se reintenta')
        return 'rejected'

    def run(self, stop_event):
        next_config = time.monotonic()
        next_send = time.monotonic()
        next_retry = time.monotonic()
        backoff_s = 0.5
        while not stop_event.is_set():
            now = time.monotonic()
            if now >= next_config:
                previous_ms = self.state['interval_ms']
                self.fetch_config()
                next_config = time.monotonic() + self.poll_s
                if previous_ms != self.state['interval_ms']:
                    next_send = min(next_send, time.monotonic() + self.state['interval_ms'] / 1000)
            if self.state['pending'] is None and now >= next_send:
                self.generate_pending()
                next_retry = time.monotonic()
            if self.state['pending'] is not None and now >= next_retry:
                outcome = self.send_pending()
                if outcome == 'retry':
                    next_retry = time.monotonic() + backoff_s
                    backoff_s = min(backoff_s * 2, 4.0)
                else:
                    backoff_s = 0.5
                    next_send = time.monotonic() + self.state['interval_ms'] / 1000
            stop_event.wait(0.05)
        log(self.node_id, f'FIN generadas={self.state["generated"]} aceptadas201={self.state["accepted"]} duplicadas200={self.state["duplicates"]} pendientes={int(self.state["pending"] is not None)}')


def main():
    parser = argparse.ArgumentParser(description='Lab3 simulador HTTP/HTTPS, sin dependencias externas')
    parser.add_argument('--config', default=str(Path(__file__).with_name('config.example.json')))
    parser.add_argument('--duration', type=float, default=30, help='Segundos; 0 para Ctrl+C')
    parser.add_argument('--fresh', action='store_true', help='Borra solo estados locales del simulador, NO datos del backend')
    args = parser.parse_args()
    cfg = read_json(args.config)
    common = cfg['common']
    state_dir = (Path(args.config).resolve().parent / '.runtime')
    if args.fresh and not (common['edge_url'].startswith('http://127.0.0.1:') or common['edge_url'].startswith('http://localhost:')):
        raise ValueError('--fresh esta reservado a pruebas locales, nunca al Edge real')
    if args.fresh and state_dir.exists():
        for p in state_dir.glob('virtual-*.json'):
            p.unlink()
    nodes = [VirtualNode(n, common, state_dir, i) for i, n in enumerate(cfg['nodes'])]
    if len({node.node_id for node in nodes}) != len(nodes) or len(nodes) < 3:
        raise ValueError('Se exigen 3 o mas IDs unicos de nodos')
    stop_event = threading.Event()
    threads = [threading.Thread(target=node.run, args=(stop_event,), daemon=True) for node in nodes]
    print(f'Iniciando {len(nodes)} nodos virtuales hacia {common["edge_url"]}; Ctrl+C para detener.', flush=True)
    for thread in threads:
        thread.start()
    try:
        if args.duration > 0:
            stop_event.wait(args.duration)
        else:
            while not stop_event.wait(0.2):
                pass
    except KeyboardInterrupt:
        pass
    finally:
        stop_event.set()
        for thread in threads:
            thread.join(timeout=3)
        print('Ejecucion terminada. Estado guardado en simulator/.runtime (excluido de Git).', flush=True)


if __name__ == '__main__':
    main()
