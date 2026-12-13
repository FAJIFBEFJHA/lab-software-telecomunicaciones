import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { browser, call, environment, json, secret, until } from './environment.mjs';

const nodesPath = '/api/v1/twin/nodes';
const frontNodes = '/api/nodes';
const configPath = '/api/v1/device/config';
const frontConfig = (id) => frontNodes + '/' + id + '/config';
const backendConfig = (id) => nodesPath + '/' + id + '/config';
const check = (condition, message) => { if (!condition) throw new Error(message); };
const jsonOptions = (method, data, extras = {}) => ({
    ...extras, method, body: JSON.stringify(data),
    headers: { 'Content-Type': 'application/json', ...extras.headers },
});

async function getLogin(twin) {
    const response = await call(twin, '/');
    const html = await response.text();
    const csrf = html.match(/name="csrf" value="([a-f0-9]{64})"/)?.[1];
    const cookieHeader = response.headers.getSetCookie().find((value) => value.startsWith('LAB3_TWIN='));
    check(response.status === 200 && csrf && /HttpOnly/i.test(cookieHeader ?? '')
        && /SameSite=Strict/i.test(cookieHeader ?? ''), 'El formulario o la cookie de sesión no son válidos.');
    return { csrf, cookie: cookieHeader.split(';')[0] };
}

function postForm(twin, path, session, fields = {}) {
    return call(twin, path, {
        method: 'POST', headers: { Cookie: session.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields),
    });
}

async function login(twin, username, password) {
    const initial = await getLogin(twin);
    const response = await postForm(twin, '/login', initial, { username, password, csrf: initial.csrf });
    const cookie = response.headers.getSetCookie().find((value) => value.startsWith('LAB3_TWIN='))?.split(';')[0];
    check(response.status === 303 && cookie && cookie !== initial.cookie, 'El login debe rotar la sesión.');
    const page = await call(twin, '/', { headers: { Cookie: cookie } });
    const csrf = (await page.text()).match(/name="csrf-token" content="([a-f0-9]{64})"/)?.[1];
    check(csrf && csrf !== initial.csrf, 'El login debe rotar el CSRF.');
    return { cookie, csrf };
}

function put(twin, id, session, value, expected, csrf = session.csrf) {
    const headers = { Cookie: session.cookie };
    if (csrf) headers['X-CSRF-Token'] = csrf;
    return json(twin, frontConfig(id), expected, jsonOptions('PUT', { interval_ms: value }, { headers }));
}

function sample(base, node, token, seq, value, state) {
    const extension = { pir_simulated: true, pir_source: node === 'virtual-demo' ? 'virtual' : 'sequence_parity' };
    if (state) Object.assign(extension, { config_version: state.version, interval_ms: state.interval_ms });
    return json(base, '/api/v1/telemetry', 201, jsonOptions('POST', {
        node_id: node, seq, timestamp: null, value, rssi: null, extensions: extension,
    }, { token }));
}

async function browserLogin(page, twin, password) {
    await page.send('Emulation.setDeviceMetricsOverride', {
        width: 1440, height: 990, deviceScaleFactor: 1, mobile: false,
    });
    await page.send('Page.navigate', { url: twin });
    await until('El acceso no apareció en Edge.', () => page.evaluate('Boolean(document.querySelector("#username"))'));
    await page.evaluate('document.querySelector("#username").value = "operador";' +
        'document.querySelector("#password").value = ' + JSON.stringify(password) + ';' +
        'document.querySelector(".login-form").requestSubmit();');
    await until('El panel no cargó vacío en el navegador.', () => page.evaluate(
        'document.querySelector("#count-total")?.textContent === "0" && document.querySelector("#map-message")?.textContent.includes("No hay nodos")'));
}

async function checkPrivacy(env, operator, deviceTokens) {
    const credentials = [...env.privateValues, ...deviceTokens];
    for (const path of ['/', '/styles.css', '/app.js', frontNodes, '/config.example.php', '/twin.private.php',
        '/src/Backend.php', '/tests/integration.mjs', '/backend/twin.local.json']) {
        const response = await call(env.twin, path, { headers: { Cookie: operator.cookie } });
        const content = await response.text();
        const publicFile = ['/', '/styles.css', '/app.js', frontNodes].includes(path);
        check(response.status === (publicFile ? 200 : 404), 'Alcance público inesperado para ' + path + '.');
        check(credentials.every((value) => !content.includes(value)), 'Una respuesta expuso credenciales.');
        check(!/\bread_bearer\b|\bcontrol_bearer\b|\bpassword_hash\b|\btoken_hash\b/.test(content), 'Una respuesta expuso campos privados.');
    }
}

async function test(work, cleanup) {
    const env = await environment(work, cleanup);
    const { twin, backend, edge, tokens, passwords, relay } = env;
    const checkNodes = (who) => json(twin, frontNodes, 200, { headers: { Cookie: who.cookie } });
    const findBackend = async (id) => (await json(backend, nodesPath, 200, { token: tokens.read })).data.find((node) => node.node_id === id);
    const selectNode = (page, id) => page.evaluate(
        'document.querySelector(".node[data-node-id=" + ' + JSON.stringify(id) + ' + "]").click()');

    await json(twin, frontNodes, 401);
    await json(twin, frontConfig('virtual-demo'), 401, jsonOptions('PUT', { interval_ms: 2000 }));
    await json(backend, nodesPath, 401, { token: secret() });
    await json(backend, nodesPath, 403, { token: tokens.control });
    const anonym = await getLogin(twin);
    check((await postForm(twin, '/login', anonym, { username: 'operador', password: passwords.operator })).status === 403,
        'Login sin CSRF aceptado.');
    check((await postForm(twin, '/login', anonym, { username: 'operador', password: 'incorrecta', csrf: anonym.csrf })).status === 401,
        'Contraseña incorrecta aceptada.');
    const viewer = await login(twin, 'consulta', passwords.viewer);
    const operator = await login(twin, 'operador', passwords.operator);
    check((await checkNodes(viewer)).data.length === 0, 'La base aislada debe iniciar vacía.');
    console.log('PASS lectura del backend y de la fachada, 401/403, login con CSRF y rotación de sesión.');

    const page = await browser(work, cleanup);
    await browserLogin(page, twin, passwords.operator);
    const physical = await env.register('esp32-demo', 'physical');
    const virtual = await env.register('virtual-demo', 'virtual');
    await until('Los nuevos nodos no aparecieron automáticamente.', () => page.evaluate(
        'document.querySelector("#count-total")?.textContent === "2" && document.querySelector("#count-physical").textContent === "1" && document.querySelector("#count-virtual").textContent === "1"'));
    check(await page.evaluate('document.querySelector(".node-symbol.physical") && Boolean(document.querySelector(".node-symbol.virtual")) && ' +
        'document.querySelector("#detail-pir").textContent === "PIR desconocido" && document.querySelector("#detail-sync").textContent === "Desconocido"'),
    'Representación física/virtual o estado sin muestras incorrecto.');
    check((await checkNodes(viewer)).data.every((node) => !node.can_control), 'El lector obtuvo capacidad de control.');
    await put(twin, 'virtual-demo', viewer, 1400, 403);
    await put(twin, 'esp32-demo', operator, 1400, 403);
    await put(twin, 'virtual-demo', operator, 1400, 403, '');
    await put(twin, 'virtual-demo', operator, 1400, 403, secret());
    await put(twin, 'virtual-demo', operator, 999, 422);
    await put(twin, 'virtual-demo', operator, 60001, 422);
    await put(twin, 'virtual-demo', operator, '1400', 422);
    const other = await env.register('virtual-denied', 'virtual');
    check((await put(twin, 'virtual-denied', operator, 1400, 403)).error.code === 'backend_control_denied',
        'No se propagó el rechazo del ámbito remoto.');
    check((await findBackend('virtual-demo')).desired.version === 0, 'Una petición inválida modificó el nodo.');
    await until('No apareció el nodo para la prueba de rechazo.', () => page.evaluate(
        'Boolean(document.querySelector("[data-node-id=virtual-denied]"))'));
    await selectNode(page, 'virtual-denied');
    await page.evaluate('document.querySelector("#interval").value = 1400; document.querySelector("#config-form").requestSubmit();');
    await until('El panel no presentó el rechazo de control.', () => page.evaluate(
        'document.querySelector("#control-message").textContent.includes("El backend denegó el control") && ' +
        'document.querySelector("#desired-version").textContent === "Versión 0"'));
    await selectNode(page, 'esp32-demo');
    for (const value of [1000, 60000, 5000]) {
        const saved = await put(twin, 'virtual-demo', operator, value, 200);
        check(saved.data.interval_ms === value, 'Falló un límite inclusivo del PUT.');
    }
    console.log('PASS altas dinámicas, lista vacía, tipos, muestras ausentes, control local/remoto, CSRF y límites 1000/60000.');

    await sample(backend, 'esp32-demo', physical, 10, 1, null);
    await until('El PIR físico de prueba no apareció.', () => page.evaluate(
        'document.querySelector("#detail-seq").textContent === "10" && document.querySelector("#detail-pir").textContent === "PIR activo" && document.querySelector("#detail-source").textContent === "Simulada"'));
    const latest = await findBackend('esp32-demo');
    await sample(backend, 'esp32-demo', physical, 9, 0, null);
    const afterDelay = await findBackend('esp32-demo');
    check(afterDelay.seq === 10 && afterDelay.value === 1 && afterDelay.received_at === latest.received_at,
        'El estado retrocedió con una entrega fuera de orden.');
    await until('La interfaz no detectó la muestra desactualizada.', () => page.evaluate(
        'document.querySelector("#detail-age").textContent.includes("Desactualizada") && document.querySelector("#detail-time").textContent.endsWith("Z") && document.querySelector("#detail-seq").textContent === "10"'));
    console.log('PASS telemetría, procedencia, secuencia atrasada, recepción UTC y umbral de antigüedad en Edge navegador.');

    env.startEdge(virtual);
    const before = await until('Edge .NET no obtuvo la configuración inicial del ensayo.', async () => {
        try {
            return (await json(edge, configPath, 200, { token: virtual })).data;
        } catch { return null; }
    });
    check(before.version === 3 && before.interval_ms === 5000, 'Los PUT de límites no persistieron sus versiones.');
    const first = await sample(edge, 'virtual-demo', virtual, 1, 1, before);
    check(first.data.state === 'queued', 'Edge no persistió la aceptación local.');
    await until('El primer reporte desde Edge no llegó a MariaDB.', async () => (await findBackend('virtual-demo')).reported?.version === 3);
    await selectNode(page, 'virtual-demo');
    await until('El nodo virtual no muestra el reporte inicial.', () => page.evaluate(
        'document.querySelector("#reported-version").textContent === "Versión 3" && document.querySelector("#detail-sync").textContent === "Sincronizado"'));
    await page.evaluate('document.querySelector("#interval").value = 1400; document.querySelector("#config-form").requestSubmit();');
    await until('El acuse PUT se confundió con la aplicación.', () => page.evaluate(
        'document.querySelector("#detail-sync").textContent === "Pendiente" && document.querySelector("#desired-version").textContent === "Versión 4" && ' +
        'document.querySelector("#desired-interval").textContent === "1400 ms" && document.querySelector("#reported-version").textContent === "Versión 3" && ' +
        'document.querySelector("#reported-interval").textContent === "5000 ms" && document.querySelector("#convergence-time").hidden'));
    await page.evaluate('document.querySelector("#config-form").requestSubmit();');
    await until('La repetición no conservó el cambio pendiente.', () => page.evaluate(
        'document.querySelector("#control-message").textContent.includes("Deseado guardado") && document.querySelector("#detail-sync").textContent === "Pendiente"'));
    const applied = await until('Edge .NET no obtuvo el deseado actualizado.', async () => {
        const { data } = await json(edge, configPath, 200, { token: virtual });
        return data.version === 4 && data.interval_ms === 1400 && data;
    });
    await sleep(applied.interval_ms);
    await sample(edge, 'virtual-demo', virtual, 2, 0, applied);
    const observed = await until('No apareció una confirmación posterior al reporte.', () => page.evaluate(
        'document.querySelector("#detail-sync").textContent === "Sincronizado" && document.querySelector("#reported-version").textContent === "Versión 4" && ' +
        'document.querySelector("#detail-seq").textContent === "2" && !document.querySelector("#convergence-time").hidden && document.querySelector("#convergence-time").textContent'));
    check(/Convergencia observada en [1-9]\d* ms/.test(observed) && (await findBackend('virtual-demo')).reported?.interval_ms === 1400,
        'Convergencia o intervalo efectivo no acreditados en MariaDB.');
    console.log('PASS control desde navegador con Edge .NET real y productor de prueba. ' + observed + '.');
    check(await page.evaluate('getComputedStyle(document.querySelector("#node-map")).display === "grid" && ' +
        'document.querySelector("#node-map").getBoundingClientRect().left < document.querySelector(".detail").getBoundingClientRect().left'),
    'En escritorio falta la disposición mapa + detalle.');
    if (process.env.LAB3_TWIN_SCREENSHOT) await page.capture(process.env.LAB3_TWIN_SCREENSHOT);
    await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    check(await page.evaluate('document.documentElement.scrollWidth <= innerWidth && ' +
        'document.querySelector(".detail").getBoundingClientRect().top > document.querySelector(".environment").getBoundingClientRect().top'),
    'En móvil hay desbordamiento o el detalle no aparece debajo del entorno.');
    console.log('PASS representación en Microsoft Edge a 1440 y 390 px.');

    relay.select('invalid');
    await until('Respuesta inválida sin indicación de datos retenidos.', () => page.evaluate(
        'document.querySelector("#read-error").textContent.includes("Respuesta inválida") && document.querySelector("#read-error").textContent.includes("Datos sin actualizar") && document.querySelector("#detail-seq").textContent === "2"'));
    relay.select('slow');
    await until('La lectura lenta no agotó el plazo.', () => page.evaluate(
        'document.querySelector("#read-error").textContent.includes("tiempo de espera") && document.querySelector("#detail-sync").textContent === "Sin verificar"'));
    relay.select('real');
    await env.stopBackend();
    await until('La caída real no preservó la última lectura válida.', () => page.evaluate(
        'document.querySelector("#read-error").textContent.includes("Backend no disponible") && document.querySelector("#count-total").textContent === "3" && document.querySelector("#detail-seq").textContent === "2" && document.querySelector("#interval").disabled'));
    env.restartBackend();
    await until('El panel no se recuperó tras reiniciar PHP.', () => page.evaluate(
        'document.querySelector("#connection-state").textContent === "Backend disponible" && document.querySelector("#read-error").hidden && document.querySelector("#detail-seq").textContent === "2"'));
    check(page.maxConcurrent() === 1, 'Se detectaron consultas periódicas superpuestas.');
    console.log('PASS respuesta inválida, timeout, pérdida real de PHP, datos retenidos y recuperación. Máximo 1 GET en vuelo.');

    await checkPrivacy(env, operator, [physical, virtual, other]);
    check((await postForm(twin, '/logout', operator)).status === 403, 'Logout sin CSRF aceptado.');
    check((await postForm(twin, '/logout', operator, { csrf: operator.csrf })).status === 303, 'No se cerró la sesión.');
    await json(twin, frontNodes, 401, { headers: { Cookie: operator.cookie } });
    console.log('PASS privacidad de recursos, Bearer y hashes; cierre de sesión protegido.');
}

const work = await mkdtemp(join(tmpdir(), 'lab3-twin-'));
const cleanup = [];
try {
    await test(work, cleanup);
} catch (error) {
    console.error('FAIL ' + error.message);
    process.exitCode = 1;
} finally {
    for (const close of cleanup.reverse()) {
        try { await close(); } catch { process.exitCode = 1; }
    }
    try {
        const directory = await realpath(work);
        check(relative(await realpath(tmpdir()), directory) === basename(directory)
            && /^lab3-twin-[A-Za-z0-9]{6}$/.test(basename(directory)), 'Directorio temporal fuera del ámbito.');
        await rm(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
    } catch {
        console.error('No se pudo retirar el directorio temporal del ensayo.');
        process.exitCode = 1;
    }
}
