"""Persistencia de productores y exclusión entre procesos."""
from contextlib import contextmanager
import json
import os
from pathlib import Path

from edge_http import unique_keys


MAX_SEQ = 9007199254740991
COUNTERS = ('accepted', 'duplicates', 'rejected', 'generated', 'retry_count')
ATTEMPTS = ('http_attempts', 'retries', 'pending_attempts')


def read_json(path):
    with Path(path).open(encoding='utf-8-sig') as file:
        return json.load(file, object_pairs_hook=unique_keys)


def save_atomic(path, data):
    tmp = path.with_name(path.name + '.tmp')
    with tmp.open('w', encoding='utf-8') as file:
        json.dump(data, file, indent=2, sort_keys=True, allow_nan=False)
        file.write('\n')
        file.flush()
        os.fsync(file.fileno())
    os.replace(tmp, path)


@contextmanager
def exclusive_state(directory):
    directory.mkdir(parents=True, exist_ok=True)
    # El sistema operativo libera el bloqueo incluso si el proceso termina abruptamente.
    # El archivo del bloqueo se conserva para que todos los procesos abran el mismo archivo.
    with (directory / '.producer.lock').open('a+b') as lock:
        try:
            if os.name == 'nt':
                import msvcrt
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise ValueError('Directorio de estado ocupado o no se pudo bloquear') from exc
        yield


def in_range(value, minimum, maximum=MAX_SEQ):
    return type(value) is int and minimum <= value <= maximum


def interval(value):
    return in_range(value, 1000, 60000)


def valid_original(original, node_id, state):
    if (not isinstance(original, dict) or set(original) !=
            {'node_id', 'seq', 'timestamp', 'rssi', 'value', 'extensions'} or
            original['node_id'] != node_id or type(original['seq']) is not int or
            original['seq'] != state['next_seq'] - 1 or original['seq'] < 1 or
            original['timestamp'] is not None or original['rssi'] is not None or
            not in_range(original['value'], 0, 1)):
        return False
    ext = original['extensions']
    return (isinstance(ext, dict) and set(ext) == {'pir_simulated', 'pir_source', 'config_version', 'interval_ms'}
            and ext['pir_simulated'] is True and ext['pir_source'] == 'virtual'
            and in_range(ext['config_version'], 0, state['config_version'])
            and interval(ext['interval_ms'])
            and (ext['config_version'] != state['config_version'] or ext['interval_ms'] == state['interval_ms']))


def load_node(path, node_id, initial_interval):
    state = dict(node_id=node_id, next_seq=1, config_version=0, interval_ms=initial_interval, pending=None,
                 blocked=None, **dict.fromkeys(COUNTERS + ATTEMPTS, 0))
    if path.is_symlink():
        raise ValueError(f'El estado de {node_id} debe ser un archivo local, no un enlace')
    if not path.exists():
        return state
    old = read_json(path)
    legacy = set(state) - set(ATTEMPTS) - {'blocked', 'node_id'}
    if not isinstance(old, dict) or (old.keys() != state.keys() and old.keys() != legacy):
        raise ValueError(f'Campos de estado inválidos para {node_id}')
    if old.keys() == legacy and old['rejected'] != 0:
        raise ValueError(f'Estado anterior de {node_id} tiene rechazos sin diagnóstico recuperable')
    state.update(old)
    pending, blocked = state['pending'], state['blocked']
    valid = (state['node_id'] == node_id and in_range(state['next_seq'], 1, MAX_SEQ + 1)
             and in_range(state['config_version'], 0)
             and interval(state['interval_ms']) and
             all(type(state[key]) is int and state[key] >= 0 for key in COUNTERS + ATTEMPTS))
    if (not valid or state['generated'] != state['next_seq'] - 1 or
            state['generated'] != state['accepted'] + state['duplicates'] + state['rejected'] + (pending is not None) or
            state['retries'] > state['http_attempts'] or state['pending_attempts'] > state['http_attempts'] or
            (pending is None and state['pending_attempts'] != 0) or
            (pending is not None and not valid_original(pending, node_id, state)) or
            (blocked is None and state['rejected'] != 0) or
            (blocked is not None and not valid_rejection(blocked, node_id, state))):
        raise ValueError(f'Estado incoherente para {node_id}; se requiere revisión del archivo')
    return state


def valid_rejection(blocked, node_id, state):
    return (isinstance(blocked, dict) and set(blocked) == {'http_status', 'reason', 'original', 'attempt'}
            and valid_original(blocked['original'], node_id, state)
            and state['pending'] is None and state['rejected'] == 1
            and in_range(blocked['attempt'], 1, state['http_attempts'])
            and (blocked['reason'] == 'tls_verification' and blocked['http_status'] is None
                 or blocked['reason'] == 'http_permanent' and in_range(blocked['http_status'], 100, 499)
                 and not 200 <= blocked['http_status'] <= 299 and blocked['http_status'] not in (408, 429)))
