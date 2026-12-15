"""Arranque privado y observaciones de la integración física y virtual."""

import argparse
import contextlib
import ctypes
import errno
import http.cookiejar
import json
import os
import msvcrt
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from urllib.error import URLError
from datetime import datetime, timezone


REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / 'simulator'))
from edge_http import EdgeClient


PRIVATE = Path(os.environ['LOCALAPPDATA']) / 'Lab3Integration'
EVIDENCE = REPO.parent / 'Lab3-Evidencias'
BACKEND = 'http://127.0.0.1:18083'
TWIN = 'http://127.0.0.1:18086'
MONITOR = 'http://127.0.0.1:18743'
PHP = Path('C:/xampp/php/php.exe')
MYSQL = Path('C:/xampp/mysql/bin/mysql.exe')
VIRTUAL = tuple(f'virtual-lab3-{number:02}' for number in range(1, 4))
NODES = ('esp32-02', 'esp32-03', *VIRTUAL)
ENV = {node: f'SIM_TOKEN_LAB3_{index}' for index, node in enumerate(VIRTUAL, 1)}
SIM = PRIVATE / 'simulator'
ORDERS = PRIVATE / 'twin-orders.jsonl'
STOP = SIM / 'detener'
NO_WINDOW = getattr(subprocess, 'CREATE_NO_WINDOW', 0)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def client(cookies=False):
    handlers = [urllib.request.ProxyHandler({}), NoRedirect()]
    if cookies:
        handlers.append(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    return urllib.request.build_opener(*handlers)


def request(browser, origin, path, method='GET', body=None, bearer=None, csrf=None):
    headers = {}
    if isinstance(body, dict):
        headers['Content-Type'] = 'application/json'
        body = json.dumps(body).encode()
    elif body is not None:
        headers['Content-Type'] = 'application/x-www-form-urlencoded'
    if bearer:
        headers['Authorization'] = 'Bearer ' + bearer
    if csrf:
        headers['X-CSRF-Token'] = csrf
    query = urllib.request.Request(origin + path, data=body, method=method, headers=headers)
    try:
        response = browser.open(query, timeout=4)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        payload = response.read().decode()
        if response.headers.get_content_type() == 'application/json':
            payload = json.loads(payload)
        return response.status, payload


def expect(result, code, check):
    status, payload = result
    if status != code:
        raise RuntimeError(f'{check}: HTTP {status}, esperado {code}.')
    return payload


def until(probe, description, seconds=45, interval=0.5):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = probe()
        if result:
            return result
        time.sleep(interval)
    raise RuntimeError(description)


def read_json(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def replace_text(path, text):
    temporary = path.with_suffix(path.suffix + '.next')
    temporary.write_text(text, encoding='utf-8')
    temporary.replace(path)


def write_json(path, value):
    replace_text(path, json.dumps(value, indent=2, ensure_ascii=False) + '\n')


def utc():
    ticks = ctypes.c_uint64()
    ctypes.windll.kernel32.GetSystemTimePreciseAsFileTime(ctypes.byref(ticks))
    seconds, fraction = divmod(ticks.value - 116444736000000000, 10_000_000)
    return datetime.fromtimestamp(seconds, timezone.utc).replace(microsecond=fraction // 10).isoformat().replace('+00:00', 'Z')


def stamp():
    return datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')


def service(action, nodes):
    env = dict(os.environ)
    for node in VIRTUAL:
        if node in nodes:
            env['Edge__Nodes__' + node] = nodes[node]
    env['Logging__Console__FormatterName'] = 'json'
    env['Logging__Console__FormatterOptions__TimestampFormat'] = "yyyy-MM-ddTHH:mm:ss.fff'Z'"
    env['Logging__Console__FormatterOptions__UseUtcTimestamp'] = 'true'
    env['Logging__LogLevel__Edge.Api.Controllers.TelemetryController'] = 'Debug'
    subprocess.run(['powershell.exe', '-NoProfile', '-File', str(PRIVATE / 'Entorno-Lab3.ps1'),
                    '-Accion', action], cwd=PRIVATE, env=env, check=True)


def twin_config(update=False):
    env = dict(os.environ, LAB3_TWIN_CAMPAIGN_PATH=str(PRIVATE / 'twin.config.php'),
               LAB3_TWIN_CAMPAIGN_NODES=json.dumps(VIRTUAL), LAB3_TWIN_CAMPAIGN_UPDATE=str(int(update)))
    source = '''<?php
    $p = getenv('LAB3_TWIN_CAMPAIGN_PATH');
    $c = require $p;
    $nodes = json_decode(getenv('LAB3_TWIN_CAMPAIGN_NODES'), true, 8, JSON_THROW_ON_ERROR);
    $next = array_values(array_unique(array_merge($c['control_nodes'], $nodes)));
    if (getenv('LAB3_TWIN_CAMPAIGN_UPDATE') === '1' && $next !== $c['control_nodes']) {
        $c['control_nodes'] = $next;
        $backup = $p . '.pre-campana';
        if (!is_file($backup) && !copy($p, $backup)) { exit(2); }
        $tmp = $p . '.next';
        if (file_put_contents($tmp, '<?php return ' . var_export($c, true) . ';' . PHP_EOL) === false
            || !rename($tmp, $p)) { exit(3); }
    }
    foreach ($c['users'] as $name => $user) {
        if ($user['role'] === 'operator') { echo $name; exit; }
    }
    exit(4);
    '''
    result = subprocess.run([str(PHP), '-d', 'display_errors=0'], input=source,
                            capture_output=True, text=True, env=env, check=False)
    if result.returncode or not re.fullmatch(r'[A-Za-z0-9_-]{1,40}', result.stdout):
        raise RuntimeError('No se pudo aplicar o leer la configuración privada de Twin.')
    return result.stdout


def provision(keys, nodes):
    backend = client()
    registered = expect(request(backend, BACKEND, '/api/v1/twin/nodes', bearer=keys['twin_read']),
                        200, 'Inventario de backend')['data']
    known = {node['node_id']: node['kind'] for node in registered}
    for node in VIRTUAL:
        if node not in nodes:
            if node in known:
                raise RuntimeError(f'{node} ya existe en backend y requiere recuperar su credencial original.')
            data = expect(request(backend, BACKEND, '/api/v1/devices', 'POST',
                                  {'node_id': node, 'name': node, 'kind': 'virtual'}, keys['admin']),
                          201, 'Alta de ' + node)['data']
            if data['node_id'] != node or not re.fullmatch(r'[a-f0-9]{64}', data['token']):
                raise RuntimeError(f'Acuse de alta inválido para {node}.')
            nodes[node] = data['token']
            write_json(PRIVATE / 'nodes.local.json', nodes)
        elif known.get(node) != 'virtual':
            raise RuntimeError(f'Identidad incompatible para {node}.')
    path = PRIVATE / 'backend' / 'twin.local.json'
    controls = read_json(path)
    merged = list(dict.fromkeys([*controls['control_nodes'], *VIRTUAL]))
    if merged != controls['control_nodes']:
        controls['control_nodes'] = merged
        write_json(path, controls)
    twin_config(update=True)
    SIM.mkdir(exist_ok=True)
    network = read_json(PRIVATE / 'network.local.json')
    write_json(SIM / 'config.json', {
        'common': {'edge_url': 'https://telemetry.lab.test:8443', 'connect_ip': network['ip'],
                   'ca_file': str(PRIVATE / 'ca.crt'), 'timeout_s': 2, 'config_poll_seconds': 2, 'seed': 2026},
        'nodes': [{'node_id': node, 'token_env': ENV[node], 'initial_interval_ms': 5000,
                   'pattern': 'seeded' if index == 1 else 'alternate'} for index, node in enumerate(VIRTUAL)],
    })


def start_simulator(nodes):
    if simulator_running():
        return None
    STOP.unlink(missing_ok=True)
    env = dict(os.environ, **{ENV[node]: nodes[node] for node in VIRTUAL})
    state = SIM / 'state'
    command = [sys.executable, '-B', str(REPO / 'simulator/simulator.py'), '--config', str(SIM / 'config.json'),
               '--state-dir', str(state), '--duration', '0', '--latency-log', '--stop-file', str(STOP)]
    if not state.exists() or all(item.name == '.producer.lock' for item in state.iterdir()):
        command.append('--initialize')
    with (SIM / 'process.log').open('ab') as log:
        return subprocess.Popen(command, cwd=REPO, env=env, stdout=log, stderr=log, creationflags=NO_WINDOW)


def virtuals_on_edge(nodes):
    network = read_json(PRIVATE / 'network.local.json')
    edge = EdgeClient('https://telemetry.lab.test:8443', ca_file=PRIVATE / 'ca.crt', connect_ip=network['ip'])
    return all(edge.request('GET', '/api/v1/device/config', nodes[node])[0] in (200, 503) for node in VIRTUAL)


def simulator_running():
    path = SIM / 'state' / '.producer.lock'
    if not path.exists():
        return False
    with path.open('r+b') as handle:
        try:
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError as error:
            if error.errno == errno.EACCES:
                return True
            raise
        msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
        return False


def stop_simulator():
    if simulator_running():
        STOP.touch()
        until(lambda: not simulator_running(), 'El simulador siguió activo tras la señal de detención.', seconds=12)


def stop_monitor():
    subprocess.run(['powershell.exe', '-NoProfile', '-File',
                    str(REPO / 'dashboard-validacion/Iniciar-Monitor.ps1'), '-Detener'], check=True, cwd=REPO)


def sqlite_rows(since):
    uri = (PRIVATE / 'edge.sqlite').as_uri() + '?mode=ro'
    with contextlib.closing(sqlite3.connect(uri, uri=True, timeout=2)) as db:
        db.row_factory = sqlite3.Row
        return [dict(row) for row in db.execute('''
            SELECT node_id, seq, received_at, delivered_at, status, processed,
                   json_extract(payload, '$.extensions.pir_source') AS pir_source,
                   json_extract(payload, '$.timestamp') AS producer_timestamp
            FROM telemetry_messages WHERE received_at >= ? ORDER BY received_at, node_id, seq
        ''', (since,)) if row['node_id'] in NODES]


def db_observations(rows):
    chosen = ','.join(f"('{row['node_id']}',{int(row['seq'])})" for row in rows)
    query = '''SELECT d.node_id,t.seq,d.kind,t.received_at,
                      JSON_UNQUOTE(JSON_EXTRACT(t.extensions,'$.pir_source'))
               FROM telemetry t JOIN devices d ON d.id=t.device_id
               WHERE (d.node_id,t.seq) IN (''' + chosen + ') ORDER BY 1,2;'
    if not chosen:
        return []
    result = subprocess.run([str(MYSQL), f'--defaults-file={PRIVATE / "root-client.ini"}',
                             '--protocol=TCP', '--host=127.0.0.1', '--port=3307', '--batch',
                             '--skip-column-names', 'lab3'], input=query, text=True, capture_output=True)
    if result.returncode:
        raise RuntimeError('Falló la consulta acotada a MariaDB.')
    return [{'node_id': node, 'seq': int(seq), 'kind': kind, 'received_at': received, 'pir_source': source}
            for node, seq, kind, received, source in (line.split('\t') for line in result.stdout.splitlines())]


def login(keys):
    browser = client(cookies=True)
    path = '/'

    def page_csrf(pattern):
        page = expect(request(browser, TWIN, path), 200, 'Página de Twin')
        match = re.search(pattern, page)
        if not match:
            raise RuntimeError('Twin no presentó el formulario o la sesión esperada.')
        return match[1]

    form = urllib.parse.urlencode({'csrf': page_csrf(r'name="csrf" value="([a-f0-9]{64})"'), 'username': twin_config(),
                                  'password': keys['twin_operator']}).encode()
    expect(request(browser, TWIN, '/login', 'POST', form), 303, 'Inicio de sesión Twin')
    return browser, page_csrf(r'name="csrf-token" content="([a-f0-9]{64})"')


def twin_nodes(browser):
    return {node['node_id']: node for node in
            expect(request(browser, TWIN, '/api/nodes'), 200, 'Lectura Twin')['data']}


def command(browser, csrf, node, interval, trace):
    started = utc()
    result = request(browser, TWIN, f'/api/nodes/{node}/config', 'PUT', {'interval_ms': interval}, csrf=csrf)
    acknowledged = utc()
    acknowledged_tick = time.perf_counter_ns()
    data = expect(result, 200, 'Orden autorizada en Twin')['data']
    target = {field: data[field] for field in ('version', 'interval_ms')}
    evidence = {'schema': 'lab3.twin_order.v1', 'node_id': node, **target,
                'request_started_utc': started, 'backend_accepted_utc': data.get('accepted_at'),
                'put_ack_utc': acknowledged, 'pending_observed_utc': None, 'converged_utc': None,
                'reported_seq': None, 'put_ack_to_observation_ms': None}

    def observe():
        state = twin_nodes(browser)[node]
        now = utc()
        if state['desired'] == target and state['reported'] == target:
            evidence.update(converged_utc=now, reported_seq=state['seq'],
                            put_ack_to_observation_ms=(time.perf_counter_ns() - acknowledged_tick) / 1_000_000)
            return True
        if state['desired'] == target and evidence['pending_observed_utc'] is None:
            evidence['pending_observed_utc'] = now
        return False

    try:
        until(observe, f'Twin no observó la versión {target["version"]} de {node}.', interval=0.25)
    finally:
        trace.append(evidence)
        with ORDERS.open('a', encoding='utf-8') as output:
            output.write(json.dumps(evidence) + '\n')


def monitor(output):
    try:
        status, response = request(client(), MONITOR, '/api/estado')
        if status == 200 and isinstance(response, dict) and response.get('monitorLab3'):
            return
    except URLError:
        pass
    subprocess.run(['powershell.exe', '-NoProfile', '-File',
                    str(REPO / 'dashboard-validacion/Iniciar-Monitor.ps1'), '-SinAbrir',
                    '-Sesiones', str(output / 'monitor'), '-RegistroEdge', str(PRIVATE / 'service-logs'),
                    '-Simulador', str(SIM / 'state'), '-OrdenesTwin', str(ORDERS)], check=True, cwd=REPO)


def measure(keys, output, sim_process):
    start = int(time.time() * 1000)
    browser, csrf = login(keys)
    trace = []
    def received():
        if sim_process and sim_process.poll() is not None:
            raise RuntimeError('El simulador terminó antes de cubrir la cohorte.')
        ready = [row for row in sqlite_rows(start) if row['status'] == 'Delivered' and row['processed']]
        if set(row['node_id'] for row in ready) != set(NODES):
            return None
        return ready

    rows = until(received, 'La cohorte de cinco nodos quedó incompleta.', seconds=55)
    write_json(output / 'edge-cohorte.json', rows)
    sql = db_observations(rows)
    write_json(output / 'mariadb-cohorte.json', sql)
    twin = twin_nodes(browser)
    write_json(output / 'twin-cohorte.json', [twin[node] for node in NODES])
    edge_keys = {(row['node_id'], row['seq']) for row in rows}
    sql_keys = {(row['node_id'], row['seq']) for row in sql}
    if edge_keys != sql_keys or any(twin[node]['seq'] < max(row['seq'] for row in rows if row['node_id'] == node)
                                    for node in NODES):
        raise RuntimeError('Diferencia de claves Edge/MariaDB o secuencia retrasada en Twin.')
    if any(row['kind'] != ('virtual' if row['node_id'] in VIRTUAL else 'physical') for row in sql):
        raise RuntimeError('Origen provisionado distinto del tipo esperado.')
    if any(row['pir_source'] != ('virtual' if row['node_id'] in VIRTUAL else 'sequence_parity') for row in rows):
        raise RuntimeError('La procedencia PIR no coincide con la identidad prevista.')
    denied_read = request(client(), TWIN, '/api/nodes')[0]
    denied_control = request(client(), BACKEND, f'/api/v1/twin/nodes/{VIRTUAL[0]}/config',
                             'PUT', {'interval_ms': 3000}, keys['twin_read'])[0]
    write_json(output / 'autorizacion.json', {'twin_lectura_sin_sesion': denied_read,
                                             'backend_control_con_credencial_de_lectura': denied_control})
    if (denied_read, denied_control) != (401, 403):
        raise RuntimeError('La separación de permisos no produjo los estados esperados.')

    try:
        for node in NODES:
            current = twin_nodes(browser)[node]['desired']['interval_ms']
            target = 3000 if current != 3000 else 4000
            try:
                command(browser, csrf, node, target, trace)
            finally:
                command(browser, csrf, node, current, trace)
    finally:
        write_json(output / 'ordenes-twin.json', trace)
    return len(rows), len(trace)


def archive(output):
    cohort = read_json(output / 'edge-cohorte.json')
    orders = read_json(output / 'ordenes-twin.json')
    start = min(row['received_at'] for row in cohort) - 2000
    end = max(int(datetime.fromisoformat(row['converged_utc'].replace('Z', '+00:00')).timestamp() * 1000)
              for row in orders if row['converged_utc']) + 2000
    time.sleep(max(0, (end - int(time.time() * 1000)) / 1000))
    write_json(output / 'edge-ventana.json', [row for row in sqlite_rows(start) if row['received_at'] <= end])
    latencies = []
    for path in sorted((SIM / 'state').glob('latency-*.jsonl')):
        for line in path.read_text(encoding='utf-8').splitlines():
            try:
                record = json.loads(line)
            except json.JSONDecodeError:
                continue
            observed = datetime.fromisoformat(record['ended_utc'].replace('Z', '+00:00')).timestamp() * 1000
            if start <= observed <= end:
                latencies.append(line)
    replace_text(output / 'latencia-productor.jsonl', '\n'.join(latencies) + '\n')
    monitor_session = expect(request(client(), MONITOR, '/api/sesion'), 200, 'Monitor')
    write_json(output / 'monitor-estado.json', {name: monitor_session.get(name) for name in
               ('nodes', 'sqlite', 'log', 'producer', 'orders', 'network', 'journalDropped', 'warning')})
    monitor_snapshot = expect(request(client(), MONITOR, '/api/exportar'), 200, 'Exportación monitor')
    write_json(output / 'monitor-sesion.json', monitor_snapshot)
    edge_log = max((PRIVATE / 'service-logs').glob('Edge-*.out'), key=lambda path: path.stat().st_mtime)
    log_rows = []
    for line in edge_log.read_text(encoding='utf-8-sig', errors='replace').splitlines():
        try:
            record = json.loads(line)
            observed = datetime.fromisoformat(record['Timestamp'].replace('Z', '+00:00')).timestamp() * 1000
        except (json.JSONDecodeError, KeyError, ValueError, TypeError):
            continue
        if start <= observed <= end:
            log_rows.append(line)
    if log_rows:
        replace_text(output / 'edge-ventana.jsonl', '\n'.join(log_rows) + '\n')
    print(f'Archivadas {len(latencies)} observaciones del simulador y {len(log_rows)} líneas de Edge.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('preintegrar', 'iniciar', 'medir', 'archivar', 'detener', 'estado'))
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    if args.action == 'archivar':
        if args.output is None or not args.output.is_dir():
            parser.error('archivar necesita --output con una corrida ya existente')
        archive(args.output.resolve())
        return
    nodes = read_json(PRIVATE / 'nodes.local.json')
    if args.action in ('detener', 'estado'):
        if args.action == 'detener':
            stop_simulator()
            stop_monitor()
        service('Detener' if args.action == 'detener' else 'Estado', nodes)
        if args.action == 'estado':
            print('Simulador:', 'Activo' if simulator_running() else 'Detenido')
        return
    keys = read_json(PRIVATE / 'credentials.local.json')
    output = (args.output or EVIDENCE / (args.action + '-' + stamp())).resolve()
    output.mkdir(parents=True, exist_ok=False)
    sim_process = None
    try:
        if args.action in ('preintegrar', 'iniciar'):
            service('Iniciar', nodes)
            if args.action == 'preintegrar':
                provision(keys, nodes)
            if not virtuals_on_edge(nodes):
                service('Reiniciar', nodes)
            sim_process = start_simulator(nodes)
            until(simulator_running, 'El simulador no pudo abrir el estado privado.', seconds=8)
            monitor(output)
            if args.action == 'iniciar':
                print(f'Twin {TWIN} | Monitor {MONITOR}')
                return
        count, orders = measure(keys, output, sim_process)
        write_json(output / 'resultado-integral.json', {'estado': 'APROBADO', 'nodos': list(NODES),
                                                       'originales_cotejados': count, 'ordenes': orders})
        archive(output)
        print(f'APROBADO: {count} originales de cinco nodos, {orders} órdenes. {output}')
    except Exception as error:
        write_json(output / 'resultado-integral.json', {'estado': 'INCOMPLETO', 'error': str(error)})
        raise


if __name__ == '__main__':
    try:
        main()
    except (OSError, RuntimeError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as error:
        print(f'Integración: {error}', file=sys.stderr)
        sys.exit(1)
