const element = (id) => document.getElementById(id);
const dashboard = element('dashboard');
const map = element('node-map');
const interval = element('interval');
const controlForm = element('config-form');
const csrf = document.querySelector('meta[name="csrf-token"]').content;
const { pollMs, staleMs, timeoutMs } = dashboard.dataset;
const tiles = new Map();
const commands = new Map();
const messages = new Map();
const clock = new Intl.DateTimeFormat('es-PE', { timeStyle: 'medium', timeZone: 'UTC', hour12: false });
const equalState = (a, b) => a?.version === b?.version && a?.interval_ms === b?.interval_ms;
const formatUtc = (ms) => clock.format(ms) + ' UTC';
const types = { physical: 'Físico', virtual: 'Virtual' };

let nodes = [];
let selected = null;
let connection = 'loading';
let lastRead = null;
let saving = false;
let sessionExpired = false;

function text(target, value) {
    if (target.textContent !== value) target.textContent = value;
}

function badge(target, value, tone = 'neutral') {
    text(target, value);
    target.dataset.tone = tone;
}

function notice(target, message, tone = 'neutral') {
    target.hidden = !message;
    badge(target, message ?? '', tone);
}

function age(receivedAt) {
    return receivedAt === null ? null : Math.max(0, Date.now() - Date.parse(receivedAt));
}

function elapsed(ms) {
    if (ms === null) return '—';
    const seconds = Math.floor(ms / 1000);
    if (seconds < 60) return seconds < 1 ? '< 1 s' : seconds + ' s';
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return minutes + ' min';
    const hours = Math.floor(minutes / 60);
    return hours < 24 ? hours + ' h' : Math.floor(hours / 24) + ' d';
}

function pir(node) {
    if (node.value === null) return ['PIR desconocido', 'neutral'];
    return node.value === 1 ? ['PIR activo', 'good'] : ['PIR inactivo', 'info'];
}

function source(node) {
    if (node.pir_simulated === null) return 'Sin indicar';
    return node.pir_simulated ? 'Simulada' : 'No simulada';
}

function sync(node, stale) {
    if (connection !== 'ready') return ['Sin verificar', 'neutral'];
    if (commands.get(node.node_id)?.result === 'pending') return ['Pendiente', 'warning'];
    if (!node.reported) return ['Desconocido', 'neutral'];
    if (stale) return ['Reporte desactualizado', 'warning'];
    return equalState(node.desired, node.reported) ? ['Sincronizado', 'good'] : ['Pendiente', 'warning'];
}

function desiredFor(node) {
    const command = commands.get(node.node_id);
    return command?.result === 'pending' && command.target.version >= node.desired.version
        ? command.target : node.desired;
}

function select(id) {
    if (selected !== id) {
        selected = id;
        const node = nodes.find((item) => item.node_id === id);
        interval.value = node ? desiredFor(node).interval_ms : '';
    }
    render();
}

function renderMap() {
    const ids = new Set(nodes.map((node) => node.node_id));
    for (const [id, tile] of tiles) {
        if (!ids.has(id)) {
            tile.remove();
            tiles.delete(id);
        }
    }
    nodes.forEach((node, index) => {
        let tile = tiles.get(node.node_id);
        if (!tile) {
            tile = element('node-template').content.firstElementChild.cloneNode(true);
            tile.dataset.nodeId = node.node_id;
            tile.addEventListener('click', () => select(node.node_id));
            tiles.set(node.node_id, tile);
        }
        if (map.children[index] !== tile) map.insertBefore(tile, map.children[index] ?? null);
        tile.setAttribute('aria-pressed', String(node.node_id === selected));
        tile.querySelector('.node-symbol').className = 'node-symbol ' + node.kind;
        text(tile.querySelector('.node-kind'), types[node.kind]);
        text(tile.querySelector('.node-id'), node.node_id);
        badge(tile.querySelector('.node-pir'), ...pir(node));
        text(tile.querySelector('.node-seq'), node.seq === null ? 'Sin secuencia' : 'Seq ' + node.seq);
        text(tile.querySelector('.node-source'), source(node));
        const ms = age(node.received_at);
        const stale = ms !== null && ms >= Number(staleMs);
        const freshness = tile.querySelector('.node-age');
        text(freshness, ms === null ? 'Sin muestra' : stale ? 'Muestra desactualizada' : 'Hace ' + elapsed(ms));
        freshness.dataset.stale = String(stale);
        text(tile.querySelector('.node-sync'), sync(node, stale)[0]);
    });
    const message = element('map-message');
    message.hidden = nodes.length > 0;
    text(message, lastRead === null ? 'Aún no hay datos del backend.' : 'No hay nodos registrados.');
    text(element('count-total'), lastRead === null ? '—' : String(nodes.length));
    text(element('count-physical'), lastRead === null ? '—' : String(nodes.filter((node) => node.kind === 'physical').length));
    text(element('count-virtual'), lastRead === null ? '—' : String(nodes.filter((node) => node.kind === 'virtual').length));
}

function renderDetail() {
    const node = nodes.find((item) => item.node_id === selected);
    element('node-detail').hidden = !node;
    element('detail-empty').hidden = Boolean(node);
    if (!node) return;

    text(element('detail-node'), node.node_id);
    element('detail-symbol').className = 'node-symbol ' + node.kind;
    badge(element('detail-kind'), types[node.kind]);
    text(element('detail-pir'), pir(node)[0]);
    text(element('detail-source'), source(node));
    text(element('detail-seq'), node.seq === null ? '—' : String(node.seq));
    const ms = age(node.received_at);
    const stale = ms !== null && ms >= Number(staleMs);
    text(element('detail-age'), stale ? elapsed(ms) + ' · Desactualizada' : elapsed(ms));
    text(element('detail-time'), node.received_at?.replace('T', ' ') ?? '—');
    badge(element('detail-sync'), ...sync(node, stale));
    for (const [prefix, state] of [['desired', desiredFor(node)], ['reported', node.reported]]) {
        text(element(prefix + '-interval'), state ? state.interval_ms + ' ms' : '—');
        text(element(prefix + '-version'), state ? 'Versión ' + state.version : 'Sin reporte');
    }
    controlForm.hidden = !node.can_control;
    element('read-only').hidden = node.can_control;
    interval.disabled = saving || connection !== 'ready';
    controlForm.querySelector('button').disabled = interval.disabled;
    const message = messages.get(selected);
    notice(element('control-message'), message?.text, message?.tone);
    const command = commands.get(selected);
    const measurement = element('convergence-time');
    measurement.hidden = command?.result !== 'confirmed' || command.duration === null;
    if (!measurement.hidden) {
        text(measurement, 'Convergencia observada en ' + command.duration + ' ms · ' + formatUtc(command.observedAt));
    }
}

function render() {
    renderMap();
    renderDetail();
}

async function request(path, options = {}) {
    const response = await fetch(path, {
        ...options, credentials: 'same-origin', cache: 'no-store',
        signal: AbortSignal.timeout(Number(timeoutMs) + 1500),
    });
    const payload = await response.json();
    if (!response.ok || payload.ok !== true || !('data' in payload)) {
        const error = new Error(payload.error?.message ?? 'Respuesta inválida de la fachada.');
        error.code = payload.error?.code;
        throw error;
    }
    return payload.data;
}

function observeCommands(started, observed, reads) {
    for (const [id, command] of commands) {
        if (command.result !== 'pending' || started < command.acknowledged) continue;
        const node = reads.find((item) => item.node_id === id);
        if (!node || node.desired.version > command.target.version) {
            command.result = 'superseded';
            messages.set(id, { text: 'La orden dejó de ser el estado deseado vigente.', tone: 'warning' });
        } else if (equalState(node.desired, command.target) && equalState(node.reported, command.target)) {
            command.result = 'confirmed';
            command.duration = command.changed ? Math.round(observed - command.acknowledged) : null;
            command.observedAt = Date.now();
            messages.set(id, {
                text: command.changed ? 'El productor reportó la configuración aplicada.' : 'La lectura coincide con el intervalo ya guardado.',
                tone: 'good',
            });
        }
    }
}

async function poll() {
    const started = performance.now();
    try {
        const reads = await request('/api/nodes');
        if (!Array.isArray(reads)) throw new Error('Respuesta inválida de la fachada.');
        observeCommands(started, performance.now(), reads);
        nodes = reads;
        lastRead = Date.now();
        connection = 'ready';
        badge(element('connection-state'), 'Backend disponible', 'good');
        text(element('last-read'), 'Última lectura válida ' + formatUtc(lastRead));
        notice(element('read-error'));
        select(nodes.some((node) => node.node_id === selected) ? selected : nodes[0]?.node_id ?? null);
    } catch (error) {
        sessionExpired = error.code === 'session_required';
        connection = 'error';
        badge(element('connection-state'), sessionExpired ? 'Sesión vencida' : 'Lectura interrumpida', 'warning');
        const reason = sessionExpired ? 'Vuelve a iniciar sesión desde la página principal.'
            : error.code ? error.message : 'La consulta no devolvió una respuesta válida.';
        const cache = lastRead === null ? ' Aún no hay una lectura válida.' : ' Se muestra la última lectura válida. Datos sin actualizar.';
        notice(element('read-error'), reason + cache, 'warning');
        render();
    } finally {
        if (!sessionExpired) setTimeout(poll, Number(pollMs));
    }
}

controlForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const node = nodes.find((item) => item.node_id === selected);
    if (saving || connection !== 'ready' || !node?.can_control) return;
    const id = node.node_id;
    const requested = Number(interval.value);
    if (!Number.isInteger(requested) || requested < 1000 || requested > 60000) {
        messages.set(id, { text: 'Indica un intervalo entero entre 1000 y 60000 ms.', tone: 'error' });
        renderDetail();
        return;
    }
    saving = true;
    const previousDesired = desiredFor(node);
    messages.set(id, { text: 'Guardando intervalo…', tone: 'info' });
    renderDetail();
    try {
        const target = await request('/api/nodes/' + encodeURIComponent(id) + '/config', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
            body: JSON.stringify({ interval_ms: requested }),
        });
        const pending = commands.get(id);
        if (pending?.result !== 'pending' || !equalState(pending.target, target)) {
            commands.set(id, {
                target, acknowledged: performance.now(), result: 'pending',
                changed: !equalState(previousDesired, target),
            });
        }
        messages.set(id, { text: 'Deseado guardado. Esperando una lectura que confirme la aplicación.', tone: 'info' });
    } catch (error) {
        const reason = error.code ? error.message : 'No se recibió un acuse válido. Consulta el deseado antes de reintentar.';
        messages.set(id, { text: reason, tone: 'error' });
    } finally {
        saving = false;
        render();
    }
});

setInterval(render, 1000);
poll();
