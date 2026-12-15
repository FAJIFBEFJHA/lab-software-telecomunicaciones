#!/usr/bin/env python3
"""Comandos de prueba del servidor mock, exclusivamente 127.0.0.1."""
import argparse
import json
from urllib import request

p = argparse.ArgumentParser(description='Control del mock Edge local')
p.add_argument('action', choices=['config','fault','stats'])
p.add_argument('--node', default='virtual-01')
p.add_argument('--interval', type=int, default=1000)
p.add_argument('--mode', choices=['telemetry_503_once','telemetry_ack_timeout_once','config_503_once'])
p.add_argument('--seq', type=int, default=2)
p.add_argument('--port', type=int, default=18083)
args = p.parse_args()
url = f'http://127.0.0.1:{args.port}'
if args.action == 'stats':
    req = request.Request(url + '/__test/stats')
else:
    if args.action == 'config':
        body = {'node_id': args.node, 'interval_ms': args.interval}
        endpoint = '/__test/config'
    else:
        if not args.mode:
            p.error('--mode obligatorio para fault')
        body = {'node_id': args.node, 'mode': args.mode, 'seq': args.seq}
        endpoint = '/__test/fault'
    req = request.Request(url + endpoint, data=json.dumps(body).encode(),
                          headers={'Content-Type': 'application/json'}, method='POST')
with request.urlopen(req, timeout=3) as resp:
    print(json.dumps(json.load(resp), indent=2, ensure_ascii=False))
