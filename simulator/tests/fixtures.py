"""Servidores loopback y certificados efímeros para las pruebas del simulador."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import ssl
import subprocess
import sys
import threading


SIMULATOR = Path(__file__).resolve().parents[1] / 'simulator.py'
TOKENS = {f'SIM_TEST_{i}': format(i, '064x') for i in range(1, 4)}


def env():
    return {**os.environ, **TOKENS}


def command(config, state, *args):
    # También permite arrancar con la distribución embebible de Windows (archivos ._pth).
    runner = ('import runpy,sys; sys.path.insert(0,sys.argv.pop(1)); '
              'runpy.run_path(sys.argv.pop(1),run_name="__main__")')
    return [sys.executable, '-B', '-c', runner, str(SIMULATOR.parent), str(SIMULATOR),
            '--config', str(config), '--state-dir', str(state), *args]


def node_config(i=1, interval_ms=1000):
    return dict(node_id=f'virtual-test-{i}', token_env=f'SIM_TEST_{i}',
                pattern='seeded', initial_interval_ms=interval_ms)


def envelope(data):
    return {'ok': True, 'data': data, 'meta': {'api_version': 'v1'}}


@contextmanager
def server(dispatch, context=None):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def handle_request(self):
            raw = self.rfile.read(int(self.headers.get('Content-Length', 0)))
            status, body, headers = dispatch(self.command, self.path, self.headers, raw)
            content = body if isinstance(body, bytes) else json.dumps(body).encode()
            try:
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                for key, value in headers.items():
                    self.send_header(key, value)
                if 'Content-Length' not in headers:
                    self.send_header('Content-Length', str(len(content)))
                self.end_headers()
                self.wfile.write(content)
            except (OSError, ssl.SSLError):
                pass  # El cliente abandonó el socket de una respuesta retrasada.

        do_GET = do_POST = handle_request

    with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as httpd:
        if context is not None:
            httpd.socket = context.wrap_socket(httpd.socket, server_side=True)
        thread = threading.Thread(target=httpd.serve_forever, kwargs={'poll_interval': 0.03})
        thread.start()
        try:
            yield httpd.server_port
        finally:
            httpd.shutdown()
            thread.join()


def openssl(directory, *args):
    subprocess.run([os.getenv('SIM_TEST_OPENSSL', 'openssl'), *args], cwd=directory,
                   check=True, capture_output=True)


def make_ca(directory, name='ca'):
    openssl(directory, 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
            '-subj', f'/CN=Lab3 {name}', '-keyout', f'{name}.key', '-out', f'{name}.pem',
            '-addext', 'basicConstraints=critical,CA:TRUE',
            '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-addext', 'subjectKeyIdentifier=hash')
    return directory / f'{name}.pem'


def make_leaf(directory, filename, name='telemetry.lab.test', expired=False):
    openssl(directory, 'req', '-new', '-newkey', 'rsa:2048', '-nodes',
            '-subj', f'/CN={name}', '-out', f'{filename}.csr', '-keyout', f'{filename}.key')
    (directory / 'index.txt').write_text('', encoding='ascii')
    (directory / 'serial').write_text('1000\n', encoding='ascii')
    (directory / 'ca.cnf').write_text(f'''[ca]
default_ca = lab
[lab]
database = index.txt
serial = serial
new_certs_dir = .
certificate = ca.pem
private_key = ca.key
default_md = sha256
default_days = 1
policy = policy
x509_extensions = server
[policy]
commonName = supplied
[server]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = DNS:{name}
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid:always
''', encoding='ascii')
    dates = ['-startdate', '20200101000000Z', '-enddate', '20200102000000Z'] if expired else []
    openssl(directory, 'ca', '-batch', '-notext', '-config', 'ca.cnf', '-in', f'{filename}.csr',
            '-out', f'{filename}.pem', *dates)
    return directory / f'{filename}.pem', directory / f'{filename}.key'


def tls_context(cert, key):
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, key)
    return context
