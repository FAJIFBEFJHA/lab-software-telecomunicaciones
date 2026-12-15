import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { openSync, closeSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createServer as httpServer } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const repo = fileURLToPath(new URL('../../', import.meta.url));
export const php = process.env.LAB3_TEST_PHP ?? 'C:/xampp/php/php.exe';
const maria = process.env.LAB3_MARIADB_BIN ?? 'C:/xampp/mysql/bin';
const browserPath = process.env.LAB3_TEST_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
export const secret = () => randomBytes(32).toString('hex');
const hash = (value) => 'sha256:' + createHash('sha256').update(value).digest('hex');
const origin = (port) => 'http://127.0.0.1:' + port;

export async function until(label, probe, timeout = 14000) {
    const deadline = performance.now() + timeout;
    while (performance.now() < deadline) {
        const value = await probe();
        if (value) return value;
        await sleep(100);
    }
    throw new Error(label);
}

export async function call(base, path, options = {}) {
    const { method = 'GET', token, body, headers, ...rest } = options;
    return fetch(base + path, {
        method, redirect: 'manual', signal: AbortSignal.timeout(6500), ...rest,
        headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
        body,
    });
}

function run(name, binary, args, input = '') {
    return new Promise((resolve, reject) => {
        const child = spawn(binary, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
        let output = '';
        child.on('error', () => reject(new Error(name + ' no pudo iniciar.')));
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk) => { output += chunk; });
        child.stdin.on('error', () => {});
        child.stdin.end(input);
        child.on('close', (code) => {
            if (code === 0) resolve(output);
            else reject(new Error(name + ' terminó con código ' + code + '.'));
        });
    });
}

function start(work, name, binary, args, env = {}) {
    const output = openSync(join(work, name + '.log'), 'a');
    const child = spawn(binary, args, {
        cwd: repo, windowsHide: true, env: { ...process.env, ...env }, stdio: ['ignore', output, output],
    });
    closeSync(output);
    const done = new Promise((resolve) => {
        child.once('error', resolve);
        child.once('close', resolve);
    });
    return {
        done,
        async stop() {
            if (child.pid && child.exitCode === null) child.kill();
            await done;
        },
    };
}

async function listen(server) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });
}

async function availablePort() {
    const socket = createServer();
    const port = await listen(socket);
    await new Promise((resolve) => socket.close(resolve));
    return port;
}

function launchPhp(work, name, port, publicDir, env) {
    return start(work, name, php, [
        '-d', 'display_errors=0', '-d', 'display_startup_errors=0',
        '-d', 'sys_temp_dir=' + work, '-d', 'upload_tmp_dir=' + work, '-d', 'session.save_path=' + work,
        '-S', '127.0.0.1:' + port, '-t', publicDir,
    ], env);
}

function jsonRequest(method, token, body) {
    return { method, token, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

export async function json(base, path, expected, options) {
    const response = await call(base, path, options);
    if (response.status !== expected) throw new Error(path + ' esperaba HTTP ' + expected + ', obtuvo ' + response.status + '.');
    return response.json();
}

function makeRelay(backend) {
    let mode = 'real';
    const server = httpServer(async (request, response) => {
        try {
            if (request.method === 'GET' && mode === 'invalid') {
                response.writeHead(200, { 'Content-Type': 'application/json' });
                response.end('{"ok":true,"data":[{}],"meta":{"api_version":"v1"}}');
                return;
            }
            if (request.method === 'GET' && mode === 'slow') {
                return;
            }
            const chunks = [];
            for await (const chunk of request) chunks.push(chunk);
            const result = await call(backend, request.url, {
                method: request.method, headers: {
                    Authorization: request.headers.authorization,
                    'Content-Type': 'application/json',
                },
                body: request.method === 'PUT' ? Buffer.concat(chunks) : undefined,
            });
            response.writeHead(result.status, { 'Content-Type': 'application/json' });
            response.end(await result.text());
        } catch {
            response.writeHead(503);
            response.end();
        }
    });
    return { server, select(value) { mode = value; } };
}

export async function environment(work, cleanup) {
    const tokens = { admin: secret(), read: secret(), control: secret() };
    const passwords = { viewer: secret(), operator: secret() };
    const sqlPassword = secret();
    const rootPassword = secret();
    const configDir = join(work, 'backend');
    const dataDir = join(work, 'maria-data');
    const [dbPort, backendPort, twinPort, edgePort] = await Promise.all(Array.from({ length: 4 }, availablePort));
    const backend = origin(backendPort);
    const twin = origin(twinPort);
    const edge = origin(edgePort);
    await mkdir(configDir);
    const initFile = join(work, 'root-init.sql');
    const rootFile = join(work, 'root.ini');
    await writeFile(initFile, "ALTER USER 'root'@'localhost' IDENTIFIED BY '" + rootPassword + "';\n");
    await writeFile(rootFile, '[client]\nuser=root\npassword=' + rootPassword + '\n');
    await run('Inicialización MariaDB', join(maria, 'mysql_install_db.exe'), [
        '--datadir=' + dataDir, '--port=' + dbPort, '--silent',
    ]);
    const database = start(work, 'mysqld', join(maria, 'mysqld.exe'), [
        '--no-defaults', '--datadir=' + dataDir, '--bind-address=127.0.0.1', '--port=' + dbPort,
        '--init-file=' + initFile, '--innodb-buffer-pool-size=32M',
    ]);
    const mysql = (sql) => run('MariaDB', join(maria, 'mysql.exe'), [
        '--defaults-file=' + rootFile, '--protocol=TCP', '--host=127.0.0.1', '--port=' + dbPort,
        '--connect-timeout=1', '--batch', '--skip-column-names',
    ], sql);
    cleanup.push(async () => {
        const graceful = await mysql('SHUTDOWN;\n').then(() => true, () => false);
        if (graceful) await database.done;
        else await database.stop();
    });
    const dbVersion = await until('MariaDB aislada no inició.', () => mysql('SELECT VERSION();\n').catch(() => null));
    await unlink(initFile);
    const schema = await readFile(join(repo, 'sql/schema.sql'), 'utf8');
    const migration = await readFile(join(repo, 'sql/lab3-backend.sql'), 'utf8');
    const tables = schema.indexOf('SET time_zone');
    if (tables < 0) throw new Error('No se encontró el DDL v1.');
    await mysql("CREATE DATABASE lab3 CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;\nUSE lab3;\n" +
        schema.slice(tables) + '\n' + migration + "\nCREATE USER 'lab3_backend'@'localhost' IDENTIFIED BY '" + sqlPassword +
        "';\nGRANT SELECT, INSERT, UPDATE ON lab3.* TO 'lab3_backend'@'localhost';\n");
    const phpConfig = (data) => '<?php return json_decode(' +
        "'" + JSON.stringify(data).replaceAll('\\', '\\\\').replaceAll("'", "\\'") + "'" + ', true, 32, JSON_THROW_ON_ERROR);';
    await writeFile(join(configDir, 'database.local.php'), phpConfig({
        host: '127.0.0.1', port: dbPort, database: 'lab3', username: 'lab3_backend', password: sqlPassword,
    }));
    await writeFile(join(configDir, 'admin.local.json'), JSON.stringify({ token_hash: hash(tokens.admin) }));
    await writeFile(join(configDir, 'twin.local.json'), JSON.stringify({
        read_token_hash: hash(tokens.read), control_token_hash: hash(tokens.control), control_nodes: ['virtual-demo'],
    }));
    const upstream = () => launchPhp(work, 'backend', backendPort, 'public', { LAB3_BACKEND_CONFIG_DIR: configDir });
    let backendProcess = upstream();
    cleanup.push(() => backendProcess.stop());
    await until('El backend real no respondió.', async () => {
        const response = await call(backend, '/api/v1/twin/nodes', { token: tokens.read }).catch(() => null);
        return response?.status === 200;
    });

    const relay = makeRelay(backend);
    const relayPort = await listen(relay.server);
    cleanup.push(() => new Promise((resolve) => {
        relay.server.close(resolve);
        relay.server.closeAllConnections();
    }));
    const makeHash = (password) => run('Hash de contraseña', php,
        ['-r', 'echo password_hash(stream_get_contents(STDIN), PASSWORD_DEFAULT);'], password);
    const loginHashes = await Promise.all([makeHash(passwords.viewer), makeHash(passwords.operator)]);
    const twinConfig = join(work, 'twin.private.php');
    await writeFile(twinConfig, phpConfig({
        backend_origin: origin(relayPort), read_bearer: tokens.read, control_bearer: tokens.control,
        control_nodes: ['virtual-demo', 'virtual-denied'], poll_ms: 400, stale_ms: 2200, backend_timeout_ms: 1000,
        users: {
            consulta: { role: 'viewer', password_hash: loginHashes[0] },
            operador: { role: 'operator', password_hash: loginHashes[1] },
        },
    }));
    const front = launchPhp(work, 'twin', twinPort, 'digital-twin/public', { LAB3_TWIN_CONFIG: twinConfig });
    cleanup.push(() => front.stop());
    await until('La fachada no respondió.', async () => (await call(twin, '/').catch(() => null))?.status === 200);
    console.log('PASS entorno aislado PHP ' + (await run('PHP', php, ['-r', 'echo PHP_VERSION;'])) +
        ' y MariaDB ' + dbVersion.trim() + ' en loopback.');
    return {
        backend, backendPort, twin, edge, tokens, passwords, relay,
        query: (sql) => mysql('USE lab3;\n' + sql),
        privateValues: [...Object.values(tokens), ...Object.values(tokens).map(hash), ...Object.values(passwords), ...loginHashes],
        async register(id, kind) {
            const body = await json(backend, '/api/v1/devices', 201,
                jsonRequest('POST', tokens.admin, { node_id: id, name: id, kind }));
            if (body.data?.node_id !== id || !/^[a-f0-9]{64}$/.test(body.data.token)) throw new Error('Acuse de alta inválido.');
            return body.data.token;
        },
        stopBackend() { return backendProcess.stop(); },
        restartBackend() { backendProcess = upstream(); },
        startEdge(nodeToken, settings = {}) {
            const dll = join(repo, 'edge/Edge.Api/bin/Release/net10.0/Edge.Api.dll');
            const nodes = typeof nodeToken === 'string' ? { 'virtual-demo': nodeToken } : nodeToken;
            const process = start(work, 'edge', 'dotnet', [dll, '--urls', edge], {
                ...Object.fromEntries(Object.entries(nodes).map(([id, token]) => ['Edge__Nodes__' + id, token])),
                Edge__DatabasePath: join(work, 'edge.sqlite'),
                Edge__Delivery__Enabled: 'true', Edge__Delivery__BackendUrl: backend,
                Edge__Delivery__PollMilliseconds: '150', Edge__ConfigurationSync__PollMilliseconds: '200',
                Edge__ConfigurationSync__Enabled: 'true', ...settings,
            });
            cleanup.push(() => process.stop());
            return process;
        },
    };
}

export async function browser(work, cleanup) {
    const profile = join(work, 'browser');
    const process = start(work, 'msedge', browserPath, [
        '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
        '--disable-background-networking', '--disable-component-update', '--remote-debugging-address=127.0.0.1',
        '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
    ]);
    cleanup.push(() => process.stop());
    const port = await until('Edge no abrió DevTools en loopback.', async () => {
        const file = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '');
        return Number(file.split(/\r?\n/)[0]);
    });
    const targets = await (await call(origin(port), '/json/list')).json();
    const page = targets.find((target) => target.type === 'page');
    if (!page) throw new Error('No se encontró la pestaña de prueba.');
    const url = new URL(page.webSocketDebuggerUrl);
    if (url.hostname !== '127.0.0.1') throw new Error('DevTools fuera de loopback.');
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true });
        ws.addEventListener('error', () => reject(new Error('No se abrió el canal de DevTools.')), { once: true });
    });
    const pending = new Map();
    const requests = new Set();
    let maxConcurrent = 0;
    let id = 0;
    let socketClosed = false;
    let received = 0;
    ws.addEventListener('close', () => { socketClosed = true; });
    ws.addEventListener('message', ({ data }) => {
        received++;
        const message = JSON.parse(data);
        if (message.method === 'Network.requestWillBeSent' && message.params.request.url.endsWith('/api/nodes')) {
            requests.add(message.params.requestId);
            maxConcurrent = Math.max(maxConcurrent, requests.size);
        }
        if (message.method === 'Network.loadingFinished' || message.method === 'Network.loadingFailed') {
            requests.delete(message.params.requestId);
        }
        pending.get(message.id)?.(message);
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
        const requestId = ++id;
        const timer = setTimeout(() => {
            pending.delete(requestId);
            reject(new Error('DevTools no respondió a ' + method + ' (' + received + ' mensajes, ' +
                (socketClosed ? 'canal cerrado' : 'canal abierto') + ').'));
        }, 10000);
        pending.set(requestId, ({ result, error }) => {
            clearTimeout(timer);
            pending.delete(requestId);
            if (error) reject(new Error('DevTools rechazó ' + method + '.'));
            else resolve(result);
        });
        ws.send(JSON.stringify({ id: requestId, method, params }));
    });
    cleanup.push(() => ws.close());
    await send('Network.enable');
    return {
        send,
        maxConcurrent: () => maxConcurrent,
        async evaluate(expression) {
            const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
            if (exceptionDetails) throw new Error('Falló una comprobación en el navegador.');
            return result.value;
        },
        async capture(path) {
            const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
            await writeFile(resolve(path), Buffer.from(data, 'base64'));
        },
    };
}
