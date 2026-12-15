#!/usr/bin/env python3
"""Simulador de nodos IoT virtuales HTTP/HTTPS (Lab 3, Issue #3).
Solo usa bibliotecas estandar de Python. Ningun token se escribe en el payload.
"""
import argparse
import hashlib
import math
import os
from pathlib import Path
import re
import signal
import threading
import time
from datetime import datetime, timezone
from functools import partial

from edge_http import BEARER, EdgeClient, encoded_json, http_json
from local_state import MAX_SEQ, exclusive_state, in_range, interval, load_node, read_json, save_atomic


NODE_ID = re.compile(r'[A-Za-z0-9_-]{1,64}')
ENV_NAME = re.compile(r'[A-Za-z_][A-Za-z0-9_]*')
RESERVED_ID = re.compile(r'CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9]', re.IGNORECASE)


def log(node, message):
    stamp = datetime.now(timezone.utc).strftime('%H:%M:%S')
    print(f'[{stamp} UTC] [{node}] {message}', flush=True)


def seconds(value, name, low, high):
    if type(value) not in (int, float) or not low <= value <= high:
        raise ValueError(f'{name} debe estar entre {low} y {high} segundos')
    return value


def utc_now():
    return datetime.now(timezone.utc).isoformat(timespec='microseconds').replace('+00:00', 'Z')


def v1_data(response):
    if not isinstance(response, dict) or response.get('ok') is not True:
        return None
    meta, data = response.get('meta'), response.get('data')
    if isinstance(meta, dict) and meta.get('api_version') == 'v1' and isinstance(data, dict):
        return data
    return None


def deterministic_value(node_id, seq, seed, pattern):
    if pattern == 'alternate':
        return seq % 2
    signature = f'{seed}|{node_id}|{seq}'.encode('utf-8')
    return hashlib.sha256(signature).digest()[0] % 2


class VirtualNode:
    def __init__(self, node_config, common, state_dir, index=0, *, client=None, samples=None, record=None):
        self.node_id = node_config['node_id']
        if (not isinstance(self.node_id, str) or not NODE_ID.fullmatch(self.node_id) or
                RESERVED_ID.fullmatch(self.node_id) or self.node_id.lower().startswith('esp32-')):
            raise ValueError('node_id virtual inválido')
        token_env = node_config['token_env']
        if not isinstance(token_env, str) or not ENV_NAME.fullmatch(token_env):
            raise ValueError(f'token_env inválido para {self.node_id}')
        self.token = os.getenv(token_env, '')
        if not (1 <= len(self.token) <= 4096 and BEARER.fullmatch(self.token)):
            raise ValueError(f'Falta una credencial Bearer válida en {token_env} para {self.node_id}')
        self.client = client or EdgeClient(common['edge_url'], ca_file=common.get('ca_file'),
                                          connect_ip=common.get('connect_ip'))
        if self.client.https and not re.fullmatch(r'[0-9a-f]{64}', self.token):
            raise ValueError(f'{token_env} debe contener un token Edge de 64 dígitos hexadecimales en minúscula')
        self.timeout_s = seconds(common.get('timeout_s', 1.0), 'timeout_s', 0.01, 60)
        self.poll_s = seconds(common.get('config_poll_seconds', 2.0), 'config_poll_seconds', 0.01, 3600)
        self.pattern = node_config.get('pattern', 'alternate')
        if self.pattern not in ('alternate', 'seeded'):
            raise ValueError('pattern debe ser alternate o seeded')
        self.seed = common.get('seed', 2026)
        if not in_range(self.seed, -MAX_SEQ):
            raise ValueError('seed debe ser un entero en el rango seguro JSON')
        self.state_file = Path(state_dir) / f'{self.node_id}.json'
        self.initial_interval = node_config.get('initial_interval_ms', 5000)
        if not interval(self.initial_interval):
            raise ValueError('initial_interval_ms debe estar entre 1000 y 60000')
        self.state = load_node(self.state_file, self.node_id, self.initial_interval)
        self.samples = samples
        self.record = record
        self.lock = threading.Lock()

    def _persist(self):
        save_atomic(self.state_file, self.state)

    def fetch_config(self):
        status, response, _ = self.client.request('GET', '/api/v1/device/config', self.token, timeout=self.timeout_s)
        if status != 200:
            log(self.node_id, f'CONFIG sin actualizar: HTTP {status or "SIN CONEXION"}; se conserva ultima valida')
            return False
        data = v1_data(response)
        if (data is None or data.get('node_id') != self.node_id or not in_range(data.get('version'), 0)
                or not interval(data.get('interval_ms'))):
            log(self.node_id, 'CONFIG invalida ignorada; se conserva ultima valida')
            return False
        new_v, new_ms = data['version'], data['interval_ms']
        with self.lock:
            old_v, old_ms = self.state['config_version'], self.state['interval_ms']
            if new_v < old_v or (new_v == old_v and new_ms != old_ms):
                log(self.node_id, f'CONFIG v{new_v} antigua o contradictoria; mantenida v{old_v}')
                return False
            if new_v > old_v:
                self.state['config_version'] = new_v
                self.state['interval_ms'] = new_ms
                self._persist()
                log(self.node_id, f'CONFIG APLICADA: v{new_v}, intervalo={new_ms} ms')
        return True

    def original(self, seq, version, interval_ms):
        return {'node_id': self.node_id, 'seq': seq, 'timestamp': None,
                'value': deterministic_value(self.node_id, seq, self.seed, self.pattern), 'rssi': None,
                'extensions': {'pir_simulated': True, 'pir_source': 'virtual',
                               'config_version': version, 'interval_ms': interval_ms}}

    def generate_pending(self, last_generated=-math.inf):
        with self.lock:
            if self.state['pending'] is not None:
                return self.state['pending']
            if self.state['blocked'] is not None:
                return None
            if time.monotonic() < last_generated + self.state['interval_ms'] / 1000:
                return None
            seq = self.state['next_seq']
            if seq > MAX_SEQ:
                raise ValueError(f'Se agotó el rango seguro de secuencias de {self.node_id}')
            message = self.original(seq, self.state['config_version'], self.state['interval_ms'])
            self.state['pending'] = message
            self.state['next_seq'] += 1
            self.state['generated'] += 1
            self._persist()
        log(self.node_id, f'GENERADO seq={seq}, value={message["value"]}, v={message["extensions"]["config_version"]}')
        return message

    def send_pending(self):
        with self.lock:
            message = self.state['pending']
            if message is None or self.state['blocked'] is not None:
                return 'nothing'
            self.state['http_attempts'] += 1
            self.state['pending_attempts'] += 1
            attempt = self.state['pending_attempts']
            self.state['retries'] += attempt > 1
            self._persist()
        started_utc = utc_now()
        started = time.perf_counter_ns()
        status, response, problem = self.client.request('POST', '/api/v1/telemetry', self.token, message, self.timeout_s)
        outcome, result = classify_post(status, response, problem, message)
        duration_ms = (time.perf_counter_ns() - started) / 1_000_000
        ended_utc = utc_now()
        with self.lock:
            if outcome == 'retry':
                self.state['retry_count'] += 1
            else:
                self.state['pending'] = None
                self.state['pending_attempts'] = 0
                if outcome == 'rejected':
                    self.state['rejected'] += 1
                    self.state['blocked'] = dict(http_status=status, reason=result, original=message, attempt=attempt)
                else:
                    self.state['accepted' if status == 201 else 'duplicates'] += 1
            self._persist()
        if self.record is not None:
            self.record(dict(schema='simulator.post_latency.v1', node_id=self.node_id, seq=message['seq'],
                             started_utc=started_utc, ended_utc=ended_utc, duration_ms=duration_ms,
                             http_status=status, result=result, attempt=attempt, tls=self.client.https))
        log(self.node_id, f'POST seq={message["seq"]} intento={attempt} HTTP={status} resultado={result}')
        return outcome

    def poll_config(self, stop_event, done, ready):
        try:
            while not stop_event.is_set() and not done.is_set():
                started = time.monotonic()
                self.fetch_config()
                ready.set()
                due = started + self.poll_s
                while not stop_event.is_set() and time.monotonic() < due:
                    if done.wait(min(0.05, max(0, due - time.monotonic()))):
                        return
        except Exception as exc:
            self.failure = exc
            stop_event.set()
            ready.set()

    def run(self, stop_event):
        self.failure = None
        if self.state['blocked'] is not None:
            log(self.node_id, 'BLOQUEADO por rechazo persistido; revisar el diagnóstico local')
            return
        done, ready = threading.Event(), threading.Event()
        poller = None
        if self.samples is None:
            poller = threading.Thread(target=self.poll_config, args=(stop_event, done, ready))
            poller.start()
        else:
            ready.set()
        last_generated = time.monotonic() if self.state['pending'] is not None else -math.inf
        next_retry = -math.inf
        backoff_s = 0.5
        try:
            while not stop_event.is_set():
                now = time.monotonic()
                if self.state['pending'] is None:
                    if self.samples is not None and self.state['generated'] >= self.samples:
                        break
                    due = last_generated + self.state['interval_ms'] / 1000
                    if ready.is_set() and now >= due and self.generate_pending(last_generated) is not None:
                        last_generated = now
                if self.state['pending'] is not None and now >= next_retry:
                    outcome = self.send_pending()
                    if outcome == 'rejected':
                        break
                    if outcome == 'retry':
                        next_retry = time.monotonic() + backoff_s
                        backoff_s = min(backoff_s * 2, 4.0)
                    else:
                        next_retry, backoff_s = -math.inf, 0.5
                stop_event.wait(0.02)
        except Exception as exc:
            self.failure = exc
            stop_event.set()
        finally:
            done.set()
            if poller is not None:
                poller.join()


def classify_post(status, response, problem, message):
    if status in (200, 201):
        # Un fallo al leer el cuerpo puede suceder después de recibir las cabeceras.
        data = v1_data(response)
        if (data is not None and data.get('node_id') == message['node_id'] and
                type(data.get('seq')) is int and data['seq'] == message['seq']):
            return 'accepted', 'accepted_new' if status == 201 else 'accepted_duplicate'
        return 'retry', problem if problem in ('timeout', 'transport') else 'invalid_ack'
    if status is not None and 200 <= status <= 299:
        return 'retry', 'invalid_ack'
    if problem == 'tls_verification':
        return 'rejected', problem
    if status is None:
        return 'retry', 'timeout' if problem == 'timeout' else 'transport'
    if status in (408, 429) or 500 <= status <= 599:
        return 'retry', 'http_transient'
    return 'rejected', 'http_permanent'


def experiment_plan(nodes, samples):
    digest = hashlib.sha256()
    profiles = []
    for node in sorted(nodes, key=lambda node: node.node_id):
        profiles.append(dict(node_id=node.node_id, seed=node.seed, pattern=node.pattern,
                             initial_interval_ms=node.initial_interval))
        if (node.state['config_version'] != 0 or node.state['interval_ms'] != node.initial_interval or
                node.state['generated'] > samples):
            raise ValueError(f'El estado de {node.node_id} no coincide con el plan experimental')
        pending = node.state['pending']
        if pending is not None and pending != node.original(pending['seq'], 0, node.initial_interval):
            raise ValueError(f'Pendiente de {node.node_id} incompatible con el plan experimental')
        for seq in range(1, samples + 1):
            digest.update(encoded_json(node.original(seq, 0, node.initial_interval)) + b'\n')
    return dict(originals_per_node=samples, sha256=digest.hexdigest(), nodes=profiles)


def config_object(value, required, optional, name):
    if not isinstance(value, dict) or not required <= value.keys() <= required | optional:
        raise ValueError(f'Campos de {name} inválidos')
    return value


def load_run(args, state_dir):
    config = config_object(read_json(args.config), {'common', 'nodes'}, {'experiment'}, 'config')
    common = config_object(config['common'], {'edge_url'},
                           {'ca_file', 'connect_ip', 'timeout_s', 'config_poll_seconds', 'seed'}, 'common')
    ca_file = common.get('ca_file')
    if ca_file is not None:
        if not isinstance(ca_file, str) or not ca_file.strip():
            raise ValueError('ca_file debe indicar el archivo PEM de la CA')
        ca_file = Path(args.config).resolve().parent / ca_file
    client = EdgeClient(common['edge_url'], ca_file=ca_file, connect_ip=common.get('connect_ip'))
    samples = None
    if 'experiment' in config:
        exp = config_object(config['experiment'], {'originals_per_node'}, set(), 'experiment')
        samples = exp['originals_per_node']
        if not in_range(samples, 1, 100000) or not args.state_dir or not client.loopback:
            raise ValueError('Experimento: requiere 1..100000 originales por nodo, --state-dir y destino loopback aislado')
    if not isinstance(config['nodes'], list) or not config['nodes']:
        raise ValueError('Se requiere al menos un nodo')
    nodes = [VirtualNode(config_object(node, {'node_id', 'token_env'}, {'pattern', 'initial_interval_ms'}, 'nodo'),
                         common, state_dir, client=client, samples=samples)
             for node in config['nodes']]
    if (len({node.node_id.lower() for node in nodes}) != len(nodes) or
            len({node.token for node in nodes}) != len(nodes)):
        raise ValueError('Cada nodo requiere una identidad y una credencial propias')
    profile = None if samples is None else experiment_plan(nodes, samples)
    manifest_file = state_dir / '.manifest.json'
    manifest = dict(schema=1, origin=client.origin, nodes=sorted(node.node_id for node in nodes), experiment=profile)
    expected = {node.state_file.name for node in nodes}
    present = {p.name for p in state_dir.glob('*.json') if not p.name.startswith('.')}
    if manifest_file.is_symlink():
        raise ValueError('El manifiesto debe ser un archivo local')
    if manifest_file.exists():
        if args.initialize or encoded_json(read_json(manifest_file)) != encoded_json(manifest) or present != expected:
            raise ValueError('El destino, los nodos, el plan o los archivos no coinciden con el estado existente')
    else:
        if present:
            if (args.initialize or samples is not None or present != expected or
                    any('http_attempts' in read_json(node.state_file) for node in nodes)):
                raise ValueError('Estado previo incompleto o incompatible con el modo solicitado')
        elif not args.initialize or any(p.name != '.producer.lock' for p in state_dir.iterdir()):
            raise ValueError('Para crear secuencias se requiere --initialize y un directorio nuevo y vacío')
        # Todas las configuraciones y estados se validan antes de efectuar escrituras o conexiones.
        save_atomic(manifest_file, manifest)
        if not present:
            for node in nodes:
                node._persist()
    return nodes, profile


def run_nodes(nodes, duration, stop_file=None):
    stop_event = threading.Event()
    previous = {sig: signal.signal(sig, lambda *_: stop_event.set()) for sig in (signal.SIGINT, signal.SIGTERM)}
    threads = [threading.Thread(target=node.run, args=(stop_event,)) for node in nodes]
    started = []
    try:
        deadline = time.monotonic() + duration if duration else math.inf
        for thread in threads:
            thread.start()
            started.append(thread)
        while any(thread.is_alive() for thread in threads) and time.monotonic() < deadline:
            if stop_event.wait(0.05) or (stop_file is not None and stop_file.is_file()):
                break
    finally:
        stop_event.set()
        for thread in started:
            thread.join()
        for sig, handler in previous.items():
            signal.signal(sig, handler)
    for node in nodes:
        if node.failure is not None:
            raise node.failure


def summarize(nodes, profile):
    entries = []
    for node in nodes:
        state = node.state
        entries.append(dict(node_id=node.node_id, generated=state['generated'], ack_201=state['accepted'],
                            ack_200=state['duplicates'], attempts=state['http_attempts'], retries=state['retries'],
                            retryable_outcomes=state['retry_count'], rejected=state['rejected'],
                            pending_seq=None if state['pending'] is None else state['pending']['seq'],
                            blocked=state['blocked'] is not None))
    complete = None if profile is None else all(
        n['ack_201'] + n['ack_200'] == profile['originals_per_node'] for n in entries)
    return dict(schema='simulator.summary.v1', nodes=entries, experiment=profile, complete=complete)


def write_latency(output, lock, entry):
    with lock:
        output.write(encoded_json(entry) + b'\n')
        output.flush()


def main():
    parser = argparse.ArgumentParser(description='Lab3 simulador HTTP/HTTPS, sin dependencias externas')
    parser.add_argument('--config', default=str(Path(__file__).with_name('config.example.json')))
    parser.add_argument('--duration', type=float, default=30, help='Segundos; 0 para Ctrl+C')
    parser.add_argument('--state-dir', type=Path, help='Directorio privado de estado; por defecto .runtime junto a la configuración')
    parser.add_argument('--initialize', action='store_true', help='Autoriza el primer uso de identidades nuevas en un directorio vacío')
    parser.add_argument('--latency-log', action='store_true', help='Registra intentos POST en JSONL dentro del estado privado')
    parser.add_argument('--stop-file', type=Path, help='Detiene los productores al aparecer este archivo local')
    args = parser.parse_args()
    try:
        if not math.isfinite(args.duration) or args.duration < 0:
            raise ValueError('duration debe ser finita y no negativa')
        state_dir = (args.state_dir or Path(args.config).resolve().parent / '.runtime').resolve()
        with exclusive_state(state_dir):
            nodes, profile = load_run(args, state_dir)
            log('SIM', f'Iniciando {len(nodes)} nodos hacia {nodes[0].client.origin}; Ctrl+C para detener')
            if args.latency_log:
                stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
                with (state_dir / f'latency-{stamp}-{os.getpid()}.jsonl').open('xb') as output:
                    record = partial(write_latency, output, threading.Lock())
                    for node in nodes:
                        node.record = record
                    run_nodes(nodes, args.duration, args.stop_file)
            else:
                run_nodes(nodes, args.duration, args.stop_file)
            summary = summarize(nodes, profile)
            save_atomic(state_dir / '.summary.json', summary)
            print(encoded_json(summary).decode('ascii'), flush=True)
            return int(summary['complete'] is False or any(n['blocked'] for n in summary['nodes']))
    except (OSError, ValueError, OverflowError, RecursionError) as exc:
        parser.exit(2, f'Simulador: {exc}\n')


if __name__ == '__main__':
    raise SystemExit(main())
