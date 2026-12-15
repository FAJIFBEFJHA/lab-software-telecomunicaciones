import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createWriteStream } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { call, environment, json, repo, until } from '../../digital-twin/tests/environment.mjs';

const individual = '/api/v1/telemetry';
const batch = individual + '/batch';
const config = '/api/v1/device/config';
const twinNodes = '/api/v1/twin/nodes';
const ids = ['virtual-demo', 'virtual-dos', 'virtual-tres'];
const tshark = 'C:/Program Files/Wireshark/tshark.exe';
const python = process.env.LAB3_CAMPAIGN_PYTHON ?? 'python';
const selected = new Set((process.argv[3] ?? 'T02,T03,T04,T05,T06').split(','));
const output = resolve(process.argv[2] ?? join(repo, '..', 'Lab3-Evidencias', 'aislado-' + Date.now()));
const measures = [];
const states = {};
const utc = () => new Date().toISOString();
const dump = (path, object) => writeFile(path, JSON.stringify(object, null, 2) + '\n');
const opts = (method, token, body, headers) => ({ method, token, body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...headers } });
const message = (node_id, seq, value) => ({ node_id, seq, value, timestamp: null, rssi: null,
    extensions: { pir_simulated: true, pir_source: 'virtual', config_version: 0, interval_ms: 5000 } });
const metric = (caso, modo, metrica, valor, unidad) => measures.push({ caso, modo, metrica, valor, unidad });

function run(binary, args, stream) {
    const child = spawn(binary, args, { cwd: repo, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: stream?.env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { if (stream?.stdout) stream.stdout.write(chunk); else stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const done = new Promise((finish) => {
        child.once('error', (error) => finish({ code: -1, stdout, stderr: String(error.code) }));
        child.once('close', (code) => finish({ code, stdout, stderr }));
    });
    return { child, done };
}

function query(work, sql) {
    const db = new DatabaseSync(join(work, 'edge.sqlite'), { readOnly: true });
    try {
        db.exec('PRAGMA busy_timeout=1000');
        return db.prepare(sql).all();
    } finally {
        db.close();
    }
}

function rows(work) {
    return query(work, 'SELECT node_id,seq,payload,status,processed,received_at,delivered_at,attempt_count ' +
        'FROM telemetry_messages ORDER BY node_id,seq');
}

async function maria(env) {
    return (await env.query("SELECT d.node_id,t.seq,t.value,JSON_UNQUOTE(JSON_EXTRACT(t.extensions,'$.pir_source')) FROM telemetry t " +
        'JOIN devices d ON d.id=t.device_id ORDER BY 1,2;')).trim().split(/\r?\n/).filter(Boolean).map(line => {
        const [node, seq, value, source] = line.split('\t');
        return { node, seq: Number(seq), value: Number(value), source };
    });
}

async function registered(env, names = ids) {
    return Object.fromEntries(await Promise.all(names.map(async node => [node, await env.register(node, 'virtual')])));
}

async function edgeReady(env, token) {
    await until('Edge aislado no escuchó.', async () =>
        [200, 503].includes((await call(env.edge, config, { token }).catch(() => ({}))).status));
}

async function caseResult(id, task) {
    try {
        await task();
        states[id] = { estado: 'APROBADO' };
    } catch (error) {
        const failure = error?.name === 'AssertionError' ? 'FALLIDO' : 'INCOMPLETO';
        states[id] = { estado: failure, detalle: error.message };
        console.error(`${id} ${failure} ${error.stack}`);
    }
    console.log(`${id} ${states[id].estado}`);
    await dump(join(output, 'estados-aislados.json'), states);
}

async function isolated(name, task) {
    const work = await mkdtemp(join(tmpdir(), 'Lab3-Campana-'));
    const dst = join(output, name);
    await mkdir(dst);
    const cleanup = [];
    let env;
    try {
        env = await environment(work, cleanup);
        await task(env, work, dst, cleanup);
    } finally {
        for (const stop of cleanup.reverse()) await stop().catch(error => console.error('Cierre aislado:', error.message));
        for (const log of ['edge.log', 'backend.log', 'twin.log', 'mysqld.log']) {
            const content = await readFile(join(work, log), 'utf8').catch(() => null);
            if (content !== null) {
                const filtered = content.replace(/\b[a-f0-9]{64}\b/gi, '[valor privado]');
                await writeFile(join(dst, log), filtered);
            }
        }
        await rm(work, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
    }
}

async function send(env, item, token, expected = 201) {
    return json(env.edge, individual, expected, opts('POST', token, item));
}

async function offline(env, work, dst) {
    const tokens = await registered(env);
    const settings = { Edge__Processing__WindowSeconds: '600', Edge__Processing__ThresholdPercent: '75',
        Edge__Delivery__MaxJitterMilliseconds: '0' };
    let edge = env.startEdge(tokens, settings);
    await edgeReady(env, tokens[ids[0]]);
    await until('Edge no almacenó la configuración inicial.', async () =>
        (await call(env.edge, config, { token: tokens[ids[0]] })).status === 200);
    const untilBoundary = 600000 - Date.now() % 600000;
    if (untilBoundary < 5000) await sleep(untilBoundary + 20);
    const cut = utc();
    await env.stopBackend();
    const offered = ids.flatMap((node, index) => [1, 1, index === 0 ? 1 : 0, 0].map((value, offset) =>
        message(node, offset + 1, value)));
    const acknowledgements = [];
    for (const original of offered) acknowledgements.push(await send(env, original, tokens[original.node_id]));
    const repeated = await send(env, offered[0], tokens[ids[0]], 200);
    await dump(join(dst, 'acuses-edge.json'), { offered, acknowledgements, repeated });
    const processed = await until('Ventanas sin procesar durante el corte.', () => {
        const local = rows(work);
        return local.length === offered.length && local.every(row => row.processed) ? local : null;
    });
    const windows = query(work, 'SELECT * FROM processing_windows ORDER BY node_id,window_start');
    const cached = await json(env.edge, config, 200, { token: tokens[ids[0]] });
    await dump(join(dst, 'durante-corte.json'), { cut, processed, windows, cached, maria: await maria(env) });

    if (selected.has('T02')) await caseResult('T02', async () => {
        assert.equal(windows.length, 3, 'Cada fixture debe caer en una sola ventana por nodo.');
        for (const [index, item] of windows.entries()) {
            assert.equal(item.total_samples, 4);
            assert.equal(item.active_samples, index === 0 ? 3 : 2);
            assert.equal(item.activity_ratio, index === 0 ? .75 : .5);
            assert.equal(item.threshold_reached, index === 0 ? 1 : 0);
        }
        assert.deepEqual(processed.map(row => JSON.parse(row.payload)), offered);
        metric('T02', 'aislado', 'originales procesados', processed.length, 'muestras');
        metric('T02', 'aislado', 'ventanas con detección', windows.filter(row => row.threshold_reached).length, 'ventanas');
    });

    if (selected.has('T03')) await caseResult('T03', async () => {
        assert.equal((await maria(env)).length, 0, 'Se observó una entrega antes de restablecer backend.');
        assert.ok(processed.every(row => row.status !== 'Delivered'));
        const stoppedEdge = utc();
        await edge.stop();
        edge = env.startEdge(tokens, settings);
        await edgeReady(env, tokens[ids[0]]);
        const afterRestart = rows(work);
        assert.deepEqual(afterRestart.map(row => [row.node_id, row.seq, row.payload]),
            processed.map(row => [row.node_id, row.seq, row.payload]));
        const restored = utc();
        env.restartBackend();
        const confirmed = await until('La cola duradera no confirmó todos los originales.', () => {
            const local = rows(work);
            return local.length === offered.length && local.every(row => row.status === 'Delivered') ? local : null;
        }, 30000);
        const stored = await maria(env);
        await dump(join(dst, 'recuperacion.json'), { cut, stoppedEdge, restored, finished: utc(), afterRestart, confirmed, stored });
        assert.deepEqual(stored.map(row => [row.node, row.seq, row.value]), offered.map(row => [row.node_id, row.seq, row.value]));
        metric('T03', 'aislado', 'originales durables durante corte', processed.length, 'muestras');
        metric('T03', 'aislado', 'recuperados verificados en MariaDB', stored.length, 'muestras');
        metric('T03', 'aislado', 'recuperación', 100 * stored.length / processed.length, '%');
        metric('T03', 'aislado', 'corte hasta restablecimiento', Date.parse(restored) - Date.parse(cut), 'ms');
        metric('T03', 'aislado', 'restablecimiento hasta última confirmación',
            Math.max(...confirmed.map(row => row.delivered_at)) - Date.parse(restored), 'ms');
    });
}

async function acknowledgements(env, work, dst, cleanup) {
    const [node] = ids;
    const tokens = await registered(env, [node]);
    const token = tokens[node];
    const trace = [];
    let lose = individual;
    let relayFailure;
    const relay = createServer(async (req, res) => {
        try {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const body = Buffer.concat(chunks);
            const upstream = await call(env.backend, req.url, { method: req.method, body,
                headers: { 'Content-Type': 'application/json', Authorization: req.headers.authorization } });
            const response = await upstream.text();
            const data = JSON.parse(response).data;
            const lost = req.url === lose && [200, 201].includes(upstream.status);
            trace.push({ at: utc(), route: req.url, bytes: body.length, status: upstream.status, lost,
                results: data?.results ?? null, seq: data?.seq ?? null });
            if (lost) {
                lose = null;
                res.destroy();
                return;
            }
            res.writeHead(upstream.status, { 'Content-Type': 'application/json' }).end(response);
        } catch (error) {
            relayFailure = error.message;
            res.destroy();
        }
    });
    await new Promise((resolvePromise, reject) => {
        relay.once('error', reject);
        relay.listen(0, '127.0.0.1', resolvePromise);
    });
    cleanup.push(() => new Promise(resolvePromise => { relay.close(resolvePromise); relay.closeAllConnections(); }));
    const settings = { Edge__Delivery__BackendUrl: 'http://127.0.0.1:' + relay.address().port,
        Edge__Delivery__MaxJitterMilliseconds: '0', Edge__ConfigurationSync__Enabled: 'false' };
    const first = message(node, 1, 1);
    let edge = env.startEdge(tokens, settings);
    try {
        await edgeReady(env, token);
        await send(env, first, token);
        await send(env, first, token, 200);
        await send(env, { ...first, value: 0 }, token, 409);
        await until('Sin confirmación tras pérdida del acuse individual.', () => rows(work).every(row => row.status === 'Delivered'));
        await edge.stop();
        lose = batch;
        edge = env.startEdge(tokens, { ...settings, Edge__Delivery__Mode: 'Batch', Edge__Delivery__BatchSize: '2',
            Edge__Delivery__BatchWaitMilliseconds: '1500' });
        await edgeReady(env, token);
        await send(env, message(node, 2, 0), token);
        await send(env, message(node, 3, 1), token);
        await until('Sin confirmación tras pérdida del acuse de lote.', () => {
            const local = rows(work);
            return local.length === 3 && local.every(row => row.status === 'Delivered');
        });
        const mixed = { messages: [first, { ...first, value: 0 }, message(node, 4, 1)] };
        const partial = await json(env.backend, batch, 200, opts('POST', token, mixed));
        const replay = await json(env.backend, batch, 200, opts('POST', token, mixed));
        const stored = await maria(env);
        await dump(join(dst, 'idempotencia.json'), { partial, replay, stored, local: rows(work) });
        assert.deepEqual(partial.data.results.map(row => row.status), [200, 409, 201]);
        assert.deepEqual(replay.data.results.map(row => row.status), [200, 409, 200]);
        assert.deepEqual(trace.filter(row => row.route === individual).map(row => [row.status, row.lost]), [[201, true], [200, false]]);
        assert.deepEqual(trace.filter(row => row.route === batch).map(row => [row.results.map(item => item.status), row.lost]),
            [[[201, 201], true], [[200, 200], false]]);
        assert.deepEqual(stored.map(row => [row.seq, row.value]), [[1, 1], [2, 0], [3, 1], [4, 1]]);
        metric('T04', 'aislado', 'acuses perdidos tras persistir', 2, 'respuestas');
        metric('T04', 'aislado', 'originales únicos en MariaDB', stored.length, 'muestras');
        metric('T04', 'aislado', 'efectos duplicados', 0, 'muestras');
    } finally {
        await dump(join(dst, 'relay-acuses.json'), { trace, relayFailure });
    }
}

async function twinSession(env, name) {
    const start = await call(env.twin, '/');
    const before = (await start.text()).match(/name="csrf" value="([a-f0-9]{64})"/)?.[1];
    assert.ok(before, 'Formulario de login sin CSRF.');
    const login = await call(env.twin, '/login', { method: 'POST', headers: { Cookie: start.headers.getSetCookie()[0].split(';')[0] },
        body: new URLSearchParams({ csrf: before, username: name, password: env.passwords[name === 'operador' ? 'operator' : 'viewer'] }) });
    assert.equal(login.status, 303);
    const Cookie = login.headers.getSetCookie()[0].split(';')[0];
    const page = await (await call(env.twin, '/', { headers: { Cookie } })).text();
    return { Cookie, 'X-CSRF-Token': page.match(/name="csrf-token" content="([a-f0-9]{64})"/)[1] };
}

async function twinRecovery(env, work, dst) {
    const [node] = ids;
    const tokens = await registered(env, [node]);
    const headers = await twinSession(env, 'operador');
    const viewer = await twinSession(env, 'consulta');
    const path = `/api/nodes/${node}/config`;
    const trace = {};
    try {
        trace.twinReadWithoutSession = (await call(env.twin, '/api/nodes')).status;
        trace.twinControlViewer = (await call(env.twin, path, opts('PUT', null, { interval_ms: 1500 }, viewer))).status;
        trace.backendReadWithControl = (await call(env.backend, twinNodes, { token: env.tokens.control })).status;
        trace.backendControlWithRead = (await call(env.backend, `${twinNodes}/${node}/config`,
            opts('PUT', env.tokens.read, { interval_ms: 1500 }))).status;
        env.startEdge(tokens);
        await edgeReady(env, tokens[node]);
        await send(env, message(node, 1, 1), tokens[node]);
        await until('Twin no observó la versión original.', async () =>
            (await json(env.twin, '/api/nodes', 200, { headers })).data[0].reported?.version === 0);
        trace.putStarted = utc();
        trace.order = (await json(env.twin, path, 200, opts('PUT', null, { interval_ms: 1500 }, headers))).data;
        trace.putAck = utc();
        trace.pending = (await json(env.twin, '/api/nodes', 200, { headers })).data[0];
        await env.stopBackend();
        trace.backendStopped = utc();
        trace.twinDuringCut = (await call(env.twin, '/api/nodes', { headers })).status;
        env.restartBackend();
        const restored = await until('Twin no recuperó lectura.', async () => {
            const response = await call(env.twin, '/api/nodes', { headers });
            return response.status === 200 ? response.json() : null;
        });
        trace.recovered = utc();
        trace.recoveredState = restored.data[0];
        await until('Edge no obtuvo la versión de control.', async () => {
            const response = await call(env.edge, config, { token: tokens[node] });
            return response.status === 200 && (await response.json()).data.version === trace.order.version;
        });
        const changed = message(node, 2, 1);
        changed.extensions = { ...changed.extensions, config_version: trace.order.version, interval_ms: 1500 };
        await send(env, changed, tokens[node]);
        trace.converged = await until('Twin no observó el reporte aplicado.', async () => {
            const observed = (await json(env.twin, '/api/nodes', 200, { headers })).data[0];
            return observed.reported?.version === trace.order.version ? observed : null;
        });
        trace.observedAt = utc();
        assert.deepEqual([trace.twinReadWithoutSession, trace.twinControlViewer, trace.backendReadWithControl,
            trace.backendControlWithRead, trace.twinDuringCut], [401, 403, 403, 403, 503]);
        assert.equal(trace.pending.reported.version, 0);
        assert.equal(trace.pending.desired.version, 1);
        assert.equal(trace.converged.reported.interval_ms, 1500);
        assert.ok(Date.parse(trace.order.accepted_at) >= Date.parse(trace.putStarted) &&
            Date.parse(trace.order.accepted_at) <= Date.parse(trace.putAck));
        metric('T05', 'aislado', 'denegaciones observadas', 4, 'respuestas');
    } finally {
        await dump(join(dst, 'twin-recuperacion.json'), trace);
    }
}

function percentile(values, percentile) {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.ceil(sorted.length * percentile) - 1] ?? null;
}

function capture(env, dst) {
    const file = join(dst, 'edge-ipv4-cabeceras.pcapng');
    const start = utc();
    const captureProcess = run(tshark, ['-i', '\\Device\\NPF_Loopback', '-f', `ip and tcp dst port ${env.backendPort}`,
        '-s', '44', '-a', 'duration:13', '-w', file]);
    return async () => {
        const result = await captureProcess.done;
        await writeFile(join(dst, 'captura.log'), result.stderr);
        if (result.code !== 0) return null;
        const decoded = await run(tshark, ['-r', file, '-T', 'fields', '-e', 'frame.time_epoch', '-e', 'ip.len',
            '-e', 'tcp.dstport', '-e', 'frame.cap_len']).done;
        if (decoded.code !== 0) return null;
        await writeFile(join(dst, 'paquetes.tsv'), decoded.stdout);
        const packets = decoded.stdout.trim().split(/\r?\n/).filter(Boolean).map(line => line.split('\t'));
        if (!packets.length || packets.some(([, length, port, captured]) => !Number(length) ||
            Number(port) !== env.backendPort || Number(captured) > 44)) return null;
        return { schema: 'lab3.network_window.v1', start_utc: start, end_utc: utc(), layer: 'ipv4',
            bytes: packets.reduce((sum, [, length]) => sum + Number(length), 0), packets: packets.length };
    };
}

async function comparisonMode(mode) {
    let result;
    await isolated('T06-' + mode, async (env, work, dst) => {
        const tokens = await registered(env);
        env.startEdge(tokens, { Edge__ConfigurationSync__Enabled: 'false', Edge__Delivery__Mode: mode,
            Edge__Delivery__BatchSize: '3', Edge__Delivery__BatchWaitMilliseconds: '2400',
            Edge__Delivery__MaxJitterMilliseconds: '0' });
        await edgeReady(env, tokens[ids[0]]);
        const nodeEnvs = ids.map((_, index) => 'LAB3_TEST_VIRTUAL_' + index);
        const file = join(work, 'simulator.json');
        await dump(file, {
            common: { edge_url: env.edge, timeout_s: 2, seed: 2026 }, experiment: { originals_per_node: 6 },
            nodes: ids.map((node, index) => ({ node_id: node, token_env: nodeEnvs[index],
                initial_interval_ms: 1000, pattern: index === 1 ? 'seeded' : 'alternate' })),
        });
        const endCapture = capture(env, dst);
        const captured = endCapture();
        await sleep(1100);
        const state = join(work, 'sim-state');
        const simLog = createWriteStream(join(dst, 'simulador.log'));
        const args = [...(python === 'py' ? ['-3.10'] : []), '-B', join(repo, 'simulator/simulator.py'), '--config', file,
            '--state-dir', state, '--initialize', '--duration', '0', '--latency-log'];
        const envVars = Object.fromEntries(ids.map((node, index) => [nodeEnvs[index], tokens[node]]));
        const simulation = await run(python, args, { stdout: simLog, env: { ...process.env, ...envVars } }).done;
        simLog.end();
        if (simulation.stderr) await writeFile(join(dst, 'simulador-error.log'), simulation.stderr);
        if (simulation.code !== 0) throw new Error(`Simulador experimental terminó con código ${simulation.code}.`);
        const confirmed = await until('Conservación de originales T06 incompleta.', () => {
            const local = rows(work);
            return local.length === 18 && local.every(row => row.status === 'Delivered') ? local : null;
        }, 14000);
        const plan = JSON.parse(await readFile(join(state, '.summary.json'), 'utf8'));
        await dump(join(dst, 'plan.json'), plan);
        const latencyFile = (await readdir(state)).find(name => /^latency-.+\.jsonl$/.test(name));
        const raw = await readFile(join(state, latencyFile), 'utf8');
        await writeFile(join(dst, 'latencia-productor.jsonl'), raw);
        const captureResult = await captured;
        if (captureResult) {
            await writeFile(join(dst, 'captura.jsonl'), JSON.stringify(captureResult) + '\n');
            await appendFile(join(output, 'red.jsonl'), JSON.stringify(captureResult) + '\n');
        }
        const backend = await maria(env);
        await dump(join(dst, 'persistencia.json'), { confirmed, backend });
        const edgeLog = await readFile(join(work, 'edge.log'), 'utf8');
        const sent = [...edgeLog.matchAll(/Solicitud de entrega (Individual|Batch) para ([\w.-]+): (\d+) muestras y (\d+) bytes de cuerpo HTTP\./g)];
        assert.ok(sent.length > 0 && sent.every(row => row[1] === mode));
        assert.ok(plan.complete);
        assert.equal(sent.reduce((sum, row) => sum + Number(row[3]), 0), 18);
        assert.deepEqual(backend.map(row => [row.node, row.seq, row.value]), confirmed.map(row =>
            [row.node_id, row.seq, JSON.parse(row.payload).value]));
        const delivery = confirmed.map(row => row.delivered_at - row.received_at);
        const acks = raw.trim().split('\n').map(line => JSON.parse(line)).filter(row => row.result === 'accepted_new');
        result = { plan, capture: captureResult, posts: sent.length, bodyBytes: sent.reduce((sum, row) => sum + Number(row[4]), 0),
            deliveryMedian: percentile(delivery, .50), deliveryP95: percentile(delivery, .95),
            producerP95: percentile(acks.map(row => row.duration_ms), .95), accepted: confirmed.length, stored: backend.length };
        await dump(join(dst, 'resultado.json'), result);
    });
    return result;
}

async function compare() {
    const normal = await comparisonMode('Individual');
    const grouped = await comparisonMode('Batch');
    const sha = plan => plan.experiment?.sha256;
    assert.match(sha(normal.plan) ?? '', /^[a-f0-9]{64}$/);
    assert.equal(sha(normal.plan), sha(grouped.plan));
    assert.equal(normal.posts, 18);
    assert.ok(grouped.posts < normal.posts);
    for (const [mode, run] of [['individual', normal], ['lotes', grouped]]) {
        metric('T06', mode, 'solicitudes POST', run.posts, 'solicitudes');
        metric('T06', mode, 'cuerpo HTTP preparado', run.bodyBytes, 'B');
        metric('T06', mode, 'tráfico IPv4 hacia backend', run.capture?.bytes ?? null, 'B');
        metric('T06', mode, 'p50 Edge a entrega', run.deliveryMedian, 'ms');
        metric('T06', mode, 'p95 Edge a entrega', run.deliveryP95, 'ms');
        metric('T06', mode, 'p95 productor a acuse Edge', run.producerP95, 'ms');
        metric('T06', mode, 'persistidas en MariaDB', run.stored, 'muestras');
    }
    const relative = (key, before, after) => metric('T06', 'comparación', key, 100 * (before - after) / before, '%');
    relative('reducción de POST', normal.posts, grouped.posts);
    relative('reducción de cuerpo HTTP', normal.bodyBytes, grouped.bodyBytes);
    if (!normal.capture || !grouped.capture) throw new Error('La captura IPv4 carece de cobertura verificable en algún modo.');
    relative('reducción de bytes IPv4', normal.capture.bytes, grouped.capture.bytes);
}

await mkdir(output, { recursive: true });
if (selected.has('T02') || selected.has('T03')) {
    try {
        await isolated('T02-T03', offline);
    } catch (error) {
        for (const id of ['T02', 'T03'].filter(id => selected.has(id) && !states[id])) {
            await caseResult(id, async () => { throw error; });
        }
    }
}
if (selected.has('T04')) await caseResult('T04', () => isolated('T04', acknowledgements));
if (selected.has('T05')) await caseResult('T05', () => isolated('T05', twinRecovery));
if (selected.has('T06')) await caseResult('T06', compare);
await dump(join(output, 'metricas-aisladas.json'), measures);
const csv = (value) => value === null ? '' : '"' + String(value).replaceAll('"', '""') + '"';
await writeFile(join(output, 'resultados-aislados.csv'), 'caso,modo,metrica,valor,unidad\n' +
    measures.map(row => Object.values(row).map(csv).join(',')).join('\n') + '\n');
console.log(output);
process.exitCode = Object.values(states).some(row => row.estado !== 'APROBADO') ? 1 : 0;
