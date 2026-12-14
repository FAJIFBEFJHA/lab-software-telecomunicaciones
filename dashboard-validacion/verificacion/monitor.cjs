"use strict";

const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { setTimeout: wait } = require("node:timers/promises");

const root = path.resolve(__dirname, "..");
const dll = path.join(root, "Monitor", "bin", "Release", "net10.0", "Lab3.Monitor.dll");
const base = fs.realpathSync(os.tmpdir());
const work = fs.mkdtempSync(path.join(base, "lab3-monitor-aislado-"));
const output = path.join(work, "sesiones");
const processes = [];
const fixtures = [];
const timings = { sqlite: new Map(), log: new Map() };
const conditions = "Fixture sintético · dos nodos · transporte loopback · mismos originales y duración";
const hash = "ab".repeat(32);

async function until(predicate, description, timeout = 8000) {
  const limit = Date.now() + timeout;
  while (Date.now() < limit) {
    const found = await predicate();
    if (found) return found;
    await wait(130);
  }
  throw new Error("Tiempo agotado · " + description);
}

async function freePort() {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

function fixture(label) {
  const database = path.join(work, label + ".sqlite");
  const log = path.join(work, label + ".log");
  const db = new DatabaseSync(database);
  fixtures.push(db);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE telemetry_messages(node_id TEXT, seq INTEGER, payload TEXT, status TEXT, received_at INTEGER,
      attempt_count INTEGER, next_retry_at INTEGER, delivered_at INTEGER, last_error TEXT, processed INTEGER DEFAULT 0,
      PRIMARY KEY(node_id, seq));
    CREATE INDEX telemetry_pending_by_node ON telemetry_messages(node_id,next_retry_at,received_at,seq) WHERE status='Pending';
    CREATE INDEX telemetry_unprocessed ON telemetry_messages(received_at,node_id,seq) WHERE processed=0;
    CREATE TABLE processing_windows(node_id TEXT, window_start INTEGER, window_end INTEGER, threshold_percent INTEGER,
      total_samples INTEGER, active_samples INTEGER, activity_ratio REAL, threshold_reached INTEGER,
      PRIMARY KEY(node_id,window_start,window_end,threshold_percent));
    WITH RECURSIVE fixture(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM fixture WHERE i<8000)
    INSERT INTO telemetry_messages SELECT CASE i%2 WHEN 0 THEN 'sintetico-b' ELSE 'sintetico-a' END,
      i+100, '{}', 'Delivered', 1700000000000+i, 1, 1700000000000+i, 1700000000100+i, NULL, 1 FROM fixture;
  `);
  fs.writeFileSync(log, "");
  return { database, log, db };
}

async function launch(fixture) {
  const port = await freePort();
  const origin = "http://127.0.0.1:" + port;
  const child = spawn("dotnet", [dll], {
    windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, LAB3_MONITOR_PORT: String(port), LAB3_MONITOR_MODE: "isolated",
      LAB3_MONITOR_DATABASE: fixture.database, LAB3_MONITOR_LOG: fixture.log, LAB3_MONITOR_OUTPUT: output }
  });
  processes.push(child);
  let log = "";
  child.stdout.on("data", chunk => { log += chunk; });
  child.stderr.on("data", chunk => { log += chunk; });
  await until(async () => {
    if (child.exitCode !== null) throw new Error(log);
    return fetch(origin + "/api/estado").then(r => r.ok).catch(() => false);
  }, "inicio del proceso .NET");
  async function request(route, body) {
    const response = await fetch(origin + route, body === undefined ? {} : {
      method: "POST", headers: { Origin: origin, "X-Lab3-Monitor": "local", "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const text = await response.text();
    const data = text ? JSON.parse(text) : {};
    if (!response.ok) throw new Error(JSON.stringify(data));
    for (const source of ["sqlite", "log"]) {
      if (data[source]?.state === "ok" && data[source].costMs !== null)
        timings[source].set(data.id + "-" + data[source].attemptedAt, data[source].costMs);
    }
    return data;
  }
  const view = query => request("/api/sesion" + (query ? "?" + query : "?seconds=60"));
  await until(async () => {
    const snapshot = await view();
    return snapshot.sqlite.state === "ok" && snapshot.log.state === "ok";
  }, "SQLite y consola listos");
  return { origin, request, view, child };
}

function append(fixture, message, at = Date.now()) {
  fs.appendFileSync(fixture.log, JSON.stringify({ Timestamp: new Date(at).toISOString(), Message: message }) + "\n");
}

function insert(fixture, sequence, timestamp) {
  fixture.db.prepare("INSERT INTO telemetry_messages VALUES (?, ?, '{}', 'Pending', ?, 0, ?, NULL, NULL, 0)")
    .run(sequence % 2 === 1 ? "sintetico-a" : "sintetico-b", sequence, timestamp, timestamp);
}

function deliver(fixture, sequence, time) {
  fixture.db.prepare("UPDATE telemetry_messages SET status='Delivered', delivered_at=? WHERE seq=?").run(time, sequence);
}

async function runCase(mode, length, latency, body, verifyCohort) {
  const source = fixture(mode);
  const server = await launch(source);
  const { request, view } = server;
  const initial = await view();
  assert.equal(initial.mode, "isolated");
  assert.equal(initial.lastSqlite.receptionRate, null);
  assert.equal(initial.counters.duplicates, null);
  assert.equal(initial.counters.posts, null);
  if (verifyCohort) {
    assert.equal((await fetch(server.origin + "/api/eventos", { method: "POST" })).status, 403);
    const rejectedHost = await new Promise((resolve, reject) => {
      http.get(server.origin, { headers: { Host: "otro-host:" + new URL(server.origin).port } }, response => {
        response.resume();
        resolve(response.statusCode);
      }).on("error", reject);
    });
    assert.equal(rejectedHost, 403);
    await request("/api/eventos", { kind: "cut_start", label: "Corte sintético" });
  }
  const plan = await request("/api/corridas", { label: "Fixture " + mode, mode, conditions, inputSha256: hash, seconds: length });
  const first = Date.now();
  insert(source, 1, first);
  insert(source, 2, first);
  const type = mode === "individual" ? "Individual" : "Batch";
  append(source, "Solicitud de entrega " + type + " para sintetico-a: " + (mode === "individual" ? 1 : 2) + " muestras y " + body + " bytes de cuerpo HTTP.");
  if (mode === "individual") append(source, "Solicitud de entrega Individual para sintetico-b: 1 muestras y 80 bytes de cuerpo HTTP.");
  if (verifyCohort) {
    append(source, "Aceptacion de telemetria para sintetico-a y secuencia 1: Duplicate.");
    append(source, "Aceptacion de telemetria para sintetico-b y secuencia 2: Conflict.");
    append(source, "Reintento para sintetico-a, secuencia 1, tras intento 1: connection_error; proxima fecha Unix ms 10.");
    source.db.prepare("INSERT INTO processing_windows VALUES ('sintetico-a', ?, ?, 75, 4, 3, 0.75, 1)").run(first, first + 10000);
    await until(async () => (await view()).lastSqlite?.pending === 2, "dos muestras pendientes");
    await request("/api/eventos", { kind: "cut_end", label: "Restablecimiento sintético" });
  }
  deliver(source, 1, first + latency);
  deliver(source, 2, first + latency + 10);
  if (verifyCohort) {
    const observed = await until(async () => {
      const snapshot = await view();
      return snapshot.recovery?.percent === 100 && snapshot;
    }, "recuperación de dos originales");
    assert.equal(observed.recovery.eligible, 2);
    assert.equal(observed.counters.posts, 2);
    assert.equal(observed.counters.preparedBytes, 180);
    assert.equal(observed.counters.duplicates, 1);
    assert.equal(observed.counters.conflicts, 1);
    assert.equal(observed.counters.errors, 1);
    const one = await view("node=sintetico-a&seconds=60");
    assert.equal(one.counters.posts, 1);
    assert.equal(one.recovery.eligible, 1);
    assert.equal(one.windows[0].ratio, .75);
    assert.equal(one.windows[0].detected, true);
    await request("/api/eventos", { kind: "cut_close", label: "Horizonte sintético" });
  }
  // Mantener un original en la ventana móvil tras el calentamiento, igual en ambos modos.
  await wait(Math.max(1, plan.start + 8700 - Date.now()));
  const last = Date.now();
  insert(source, 3, last);
  append(source, "Solicitud de entrega " + type + " para sintetico-a: 1 muestras y 65 bytes de cuerpo HTTP.");
  deliver(source, 3, last + latency);
  const result = await until(async () => {
    await view();
    const rows = (await request("/api/corridas")).finished;
    return rows.find(row => row.plan.id === plan.id);
  }, "cierre persistido de la corrida " + mode, 9000);
  assert.deepEqual([result.accepted, result.confirmed, result.deliveryP50, result.deliveryP95], [3, 3, latency, latency + 10]);
  assert.equal(result.requests, mode === "individual" ? 3 : 2);
  assert.equal(result.bodyBytes, mode === "individual" ? 245 : 325);
  assert.equal(result.modeMatches, true);
  const recent = await view();
  assert.ok(recent.sqlSeries.some(point => point.receptionRate >= .1 && point.deliveryRate >= .1));
  assert.ok(recent.trafficSeries.some(point => point.bodyRate > 0));
  return { server, source, result };
}

async function stop(server) {
  const gone = once(server.child, "exit");
  await server.request("/api/cerrar", {});
  await gone;
}

async function recover(server, source) {
  source.db.close();
  fs.renameSync(source.database, source.database + ".ausente");
  fs.renameSync(source.log, source.log + ".ausente");
  const missing = await until(async () => {
    const data = await server.view();
    return data.sqlite.state === "unavailable" && data.log.state === "unavailable" && data;
  }, "corte de ambas fuentes");
  assert.equal(missing.sqlSeries.at(-1).pending, null);
  assert.ok(Number.isFinite(missing.lastSqlite.pending));
  assert.equal(missing.trafficSeries.at(-1).bodyRate, null);
  fs.renameSync(source.database + ".ausente", source.database);
  fs.renameSync(source.log + ".ausente", source.log);
  source.db = new DatabaseSync(source.database);
  fixtures.push(source.db);
  const recovery = await until(async () => {
    const snapshot = await server.view();
    return snapshot.sqlite.state === "ok" && snapshot.log.state === "ok" && snapshot;
  }, "reconexión automática");
  assert.equal(recovery.lastSqlite.receptionRate, null);
  fs.appendFileSync(source.log, "Solicitud de entrega Batch para sintetico-a: 1 muestras y 20 bytes de cuerpo HTTP.\n");
  const plain = await until(async () => {
    const snapshot = await server.view();
    return snapshot.trafficClock === "read" && snapshot;
  }, "registro de texto sin hora de origen");
  assert.equal(plain.trafficSeries.at(-1).bodyRate, null);
  const count = plain.counters.posts;
  assert.ok(count >= 1);
  await server.request("/api/reiniciar-contadores", {});
  const reset = await server.view();
  assert.equal(reset.counters.posts, 0);
  const exported = await server.request("/api/exportar");
  assert.equal(exported.mode, "isolated");
  assert.equal(exported.samples.filter(row => row.receivedAt >= exported.started).length, 3);
  assert.ok(exported.sampleObservations.some(row => row.value.deliveredAt !== null && Number.isFinite(row.acquiredAt)));
  assert.ok(exported.logEvents.some(row => row.eventAt === null && row.bytes === 20));
}

async function browser(server) {
  if (!process.env.LAB3_MONITOR_TEST_BROWSER) return;
  const profile = path.join(work, "chromium");
  fs.mkdirSync(profile);
  const chrome = spawn(process.env.LAB3_MONITOR_TEST_BROWSER, ["--headless=new", "--disable-gpu",
    "--disable-background-networking", "--no-first-run", "--remote-debugging-port=0", "--user-data-dir=" + profile,
    ...(process.env.LAB3_BROWSER_TEST_FALLBACK === "1" ? ["--no-sandbox", "--disable-software-rasterizer"] : []),
    "about:blank"], { windowsHide: true, stdio: "ignore" });
  processes.push(chrome);
  const address = await until(() => {
    const file = path.join(profile, "DevToolsActivePort");
    return fs.existsSync(file) && fs.readFileSync(file, "utf8").trim();
  }, "canal de Chromium");
  const [port, route] = address.split(/\r?\n/);
  const ws = new WebSocket("ws://127.0.0.1:" + port + route);
  await Promise.race([once(ws, "open"), wait(6000).then(() => { throw Error("No respondió Chromium."); })]);
  const pending = new Map(), remote = [], exceptions = [];
  let serial = 0;
  ws.addEventListener("message", event => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) pending.get(message.id)(message);
    if (message.method === "Runtime.exceptionThrown") exceptions.push(message.params.exceptionDetails.text);
    if (message.method === "Network.requestWillBeSent" && /^https?:/.test(message.params.request.url) &&
        !message.params.request.url.startsWith(server.origin + "/")) remote.push(message.params.request.url);
  });
  async function send(method, params, sessionId) {
    const message = await new Promise((resolve, reject) => {
      const id = ++serial;
      const timer = setTimeout(() => reject(new Error("Chromium no respondió a " + method)), 6000);
      pending.set(id, response => { pending.delete(id); clearTimeout(timer); resolve(response); });
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
    if (message.error) throw new Error(message.error.message);
    return message.result;
  }
  try {
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const page = (method, params = {}) => send(method, params, sessionId);
    await page("Runtime.enable");
    await page("Network.enable");
    await page("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
    await page("Page.navigate", { url: server.origin + "/" });
    const evaluate = async expression => {
      const response = await page("Runtime.evaluate", { expression, returnByValue: true });
      if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
      return response.result.value;
    };
    await until(() => evaluate("document.querySelectorAll('.chart').length === 4"), "vista 2 × 2");
    assert.equal(await evaluate("document.querySelectorAll('.stat').length"), 6);
    assert.match(await evaluate("document.querySelector('#mode').innerText"), /aislado/);
    assert.equal(await evaluate("getComputedStyle(document.body).backgroundColor"), "rgb(17, 18, 23)");
    assert.ok(await evaluate("document.querySelector('.tables').getBoundingClientRect().bottom < innerHeight"));
    await evaluate("document.querySelector('.plot').dispatchEvent(new PointerEvent('pointermove', {clientX:450}))");
    assert.equal(await evaluate("document.querySelectorAll('.cursor[visibility=visible]').length"), 4);
    assert.equal(await evaluate("document.querySelectorAll('.tooltip:not([hidden])').length"), 1);
    await evaluate("document.querySelector('.plot').dispatchEvent(new PointerEvent('pointerleave'))");
    await evaluate("document.querySelector('.plot').focus()");
    await wait(1100);
    assert.equal(await evaluate("document.activeElement === document.querySelector('.plot')"), true);
    await evaluate("document.activeElement.blur()");
    const pause = await evaluate("document.querySelector('#pause').click(); document.querySelector('#clock').title");
    assert.match(pause, /antigüedad/);
    const frozen = await evaluate("document.querySelector('#clock').textContent.split('Ventana al ')[1]");
    const prior = (await server.view()).sqlite.attemptedAt;
    await until(async () => (await server.view()).sqlite.attemptedAt > prior, "adquisición durante pausa");
    assert.equal(await evaluate("document.querySelector('#clock').textContent.split('Ventana al ')[1]"), frozen);
    await evaluate("document.querySelector('#pause').click()");
    if (process.env.LAB3_MONITOR_SCREENSHOT) {
      const image = await page("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(process.env.LAB3_MONITOR_SCREENSHOT, Buffer.from(image.data, "base64"));
    }
    await evaluate("document.querySelector('#tab-compare').click()");
    await until(() => evaluate("document.querySelector('#run-individual').options.length === 2 && document.querySelector('#run-batch').options.length === 2"),
      "corridas disponibles en la segunda vista");
    await evaluate("for (const id of ['run-individual','run-batch']) { const s=document.getElementById(id); s.selectedIndex=1; s.dispatchEvent(new Event('change')); }");
    assert.match(await evaluate("document.querySelector('#pair-result').innerText"), /reducción[\s\S]+aumento/);
    assert.deepEqual(remote, []);
    assert.deepEqual(exceptions, []);
    console.log("Chromium 1920 × 1080 · 6 indicadores, 4 gráficos, cursor sincronizado, pausa con adquisición y comparación.");
  } finally {
    ws.close();
    chrome.kill();
  }
}

async function main() {
  assert.ok(fs.existsSync(dll), "Compila Monitor/Lab3.Monitor.csproj en Release.");
  const individual = await runCase("individual", 12, 80, 100, true);
  await stop(individual.server);
  individual.source.db.close();
  const batch = await runCase("batch", 12, 210, 260, false);
  await browser(batch.server);
  await recover(batch.server, batch.source);
  await stop(batch.server);
  batch.source.db.close();
  assert.equal(fs.readdirSync(output).filter(name => name.endsWith(".jsonl")).length, 2);
  assert.equal(fs.readdirSync(output).filter(name => name.startsWith("corrida-")).length, 2);
  console.log("SQLite y logs sintéticos · tasas, latencias, deduplicación y conflictos, recuperación, exportación y reconexión verificados.");
  for (const [name, measured] of Object.entries(timings)) {
    const values = [...measured.values()].sort((a, b) => a - b);
    const quantile = p => values[Math.ceil(p * values.length) - 1].toFixed(3);
    console.log(name + " · n=" + values.length + " · p50=" + quantile(.5) + " ms · p95=" + quantile(.95) + " ms · máx=" + values.at(-1).toFixed(3) + " ms");
  }
}

main().catch(error => {
  console.error(error.stack);
  process.exitCode = 1;
}).finally(async () => {
  for (const fixture of fixtures) {
    try { fixture.close(); } catch { }
  }
  for (const process of processes) {
    if (process.exitCode !== null || process.signalCode !== null) continue;
    const exited = once(process, "exit");
    process.kill();
    await Promise.race([exited, wait(1500)]);
  }
  const target = fs.realpathSync(work);
  if (path.dirname(target) === base && path.basename(target).startsWith("lab3-monitor-aislado-")) {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
