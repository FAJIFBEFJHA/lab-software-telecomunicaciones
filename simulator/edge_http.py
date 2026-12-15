"""Transporte directo al origen Edge, con verificación TLS de Python."""
import http.client
import ipaddress
import json
import re
import socket
import ssl
from urllib.parse import urlsplit


BEARER = re.compile(r'[A-Za-z0-9._~+/\-]+=*', re.ASCII)
HOST = re.compile(r'[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?', re.ASCII)


def address(value):
    try:
        if isinstance(value, str) and '%' not in value:
            return ipaddress.ip_address(value)
    except ValueError:
        pass
    return None


def parse_url(url, *, origin=False):
    if not isinstance(url, str) or re.search(r'[\s\x00-\x1f\x7f\\%@?#]', url):
        raise ValueError('URL de Edge inválida')
    parts = urlsplit(url)
    host = parts.hostname
    ip = address(host)
    if (parts.scheme not in ('http', 'https') or not host or
            (ip is None and (len(host) > 253 or not all(HOST.fullmatch(x) for x in host.split('.')))) or
            (origin and parts.path not in ('', '/'))):
        raise ValueError('edge_url debe ser un origen HTTP(S) válido, sin ruta ni credenciales')
    # La autoridad completa debe ser el host validado y, opcionalmente, un puerto decimal.
    authority = f'[{host}]' if ip is not None and ip.version == 6 else host
    if not re.fullmatch(re.escape(authority) + r'(?::[0-9]+)?', parts.netloc.lower()):
        raise ValueError('Autoridad de Edge inválida')
    port = parts.port if parts.port is not None else (443 if parts.scheme == 'https' else 80)
    if port == 0:
        raise ValueError('Puerto de Edge inválido')
    if parts.scheme == 'http' and not (host == 'localhost' or (ip is not None and ip.is_loopback)):
        raise ValueError('HTTP sin TLS solo se permite en loopback')
    return parts, port, authority


def encoded_json(value):
    return json.dumps(value, separators=(',', ':'), sort_keys=True, allow_nan=False).encode('utf-8')


def unique_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('Clave JSON repetida')
        result[key] = value
    return result


def invalid_number(_):
    raise ValueError('Constante numérica inválida en JSON')


class MappedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, host, port, *, connect_ip, timeout, context):
        super().__init__(host, port, timeout=timeout, context=context)
        self.connect_ip = connect_ip
        self.context = context

    def connect(self):
        # La IP solo determina el socket. El URL conserva Host, SNI y nombre verificado.
        sock = socket.create_connection((self.connect_ip, self.port), self.timeout)
        try:
            self.sock = self.context.wrap_socket(sock, server_hostname=self.host)
        except BaseException:
            sock.close()
            raise


class EdgeClient:
    def __init__(self, url, *, ca_file=None, connect_ip=None):
        parts, self.port, authority = parse_url(url, origin=True)
        self.origin = f'{parts.scheme}://{authority}:{self.port}'
        self.host = parts.hostname
        self.https = parts.scheme == 'https'
        if not self.https and (ca_file is not None or connect_ip is not None):
            raise ValueError('ca_file y connect_ip requieren HTTPS')
        if connect_ip is not None and (not self.https or address(connect_ip) is None):
            raise ValueError('connect_ip debe ser una IP literal para HTTPS')
        self.connect_ip = connect_ip
        # HTTP a localhost usa una dirección fija incluso si DNS/hosts fue alterado.
        self.destination = connect_ip or ('127.0.0.1' if self.host == 'localhost' else self.host)
        ip = address(self.destination)
        self.loopback = ip is not None and ip.is_loopback
        self.context = ssl.create_default_context(cafile=ca_file) if self.https else None

    def request(self, method, path, token, body=None, timeout=2):
        if not isinstance(token, str) or not (1 <= len(token) <= 4096 and BEARER.fullmatch(token)):
            raise ValueError('Credencial Bearer inválida')
        payload = None if body is None else encoded_json(body)
        headers = {'Authorization': f'Bearer {token}', 'Accept': 'application/json'}
        if payload is not None:
            headers['Content-Type'] = 'application/json'
        if self.https:
            conn = MappedHTTPSConnection(self.host, self.port, connect_ip=self.destination,
                                         timeout=timeout, context=self.context)
        else:
            conn = http.client.HTTPConnection(self.destination, self.port, timeout=timeout)
        status = None
        try:
            # http.client no usa proxies de entorno ni sigue Location.
            conn.request(method, path, body=payload, headers=headers)
            with conn.getresponse() as response:
                status = response.status
                if status not in (200, 201):
                    return status, None, None
                raw = response.read(16385)
                if len(raw) > 16384:
                    return status, None, None
                if response.length:
                    return status, None, 'transport'
                return status, json.loads(raw.decode('utf-8'), object_pairs_hook=unique_keys,
                                          parse_constant=invalid_number), None
        except ssl.SSLCertVerificationError:
            return status, None, 'tls_verification'
        except TimeoutError:
            return status, None, 'timeout'
        except (OSError, http.client.HTTPException):
            return status, None, 'transport'
        except (ValueError, RecursionError):
            return status, None, None
        finally:
            conn.close()


def http_json(method, url, token, body=None, timeout=2):
    """Cliente de conveniencia para las herramientas y pruebas locales."""
    parts, port, authority = parse_url(url)
    client = EdgeClient(f'{parts.scheme}://{authority}:{port}')
    status, data, problem = client.request(method, parts.path or '/', token, body, timeout)
    return status, data if problem is None else {'connection_error': problem}
