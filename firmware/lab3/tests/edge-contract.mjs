import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const [cert, pfx] = process.argv.slice(2);
const password = process.env.LAB3_TEST_PFX_PASSWORD;
assert(cert && pfx && password, "Uso: LAB3_TEST_PFX_PASSWORD + node tests/edge-contract.mjs cert.pem edge.pfx");
const ca = await readFile(cert);
const edgeDll = fileURLToPath(new URL("../../../edge/Edge.Api/bin/Release/net10.0/Edge.Api.dll", import.meta.url));
const work = await mkdtemp(join(tmpdir(), "lab3-fw-edge-"));
const ids = ["esp32-02", "esp32-03"];
const bearer = new Map(ids.map(id => [id, "a" + randomBytes(32).toString("hex").slice(1)]));
let desired = { version: 0, interval_ms: 5000 };
const configPath = "/api/v1/device/config";
const postPath = "/api/v1/telemetry";
const fixture = http.createServer((req, res) => {
  const node = ids.find(id => req.headers.authorization === "Bearer " + bearer.get(id));
  if (req.method !== "GET" || req.url !== configPath || !node) {
    res.writeHead(403).end();
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true, data: { node_id: node, ...desired }, meta: { api_version: "v1" } }));
});
let edge;
let closed;
let port;
const call = (id, path, body, options = {}) => new Promise((resolve, reject) => {
  const headers = { Authorization: "Bearer " + bearer.get(id) };
  if (body) headers["Content-Type"] = "application/json";
  const request = https.request({
    host: "127.0.0.1", port, servername: "telemetry.lab.test", ca, path,
    method: body ? "POST" : "GET", headers, ...options,
  }, response => {
    let data = "";
    response.setEncoding("utf8");
    response.on("data", chunk => { data += chunk; });
    response.on("error", reject);
    response.on("end", () => {
      try { resolve([response.statusCode, JSON.parse(data)]); }
      catch { reject(new Error("Edge no devolvió el JSON v1 esperado.")); }
    });
  });
  request.setTimeout(2500, () => request.destroy(new Error("Edge excedió el plazo de prueba.")));
  request.on("error", reject);
  request.end(body);
});

async function until(test) {
  const limit = Date.now() + 15000;
  do {
    if (await test()) return;
    await sleep(100);
  } while (Date.now() < limit);
  throw new Error("Edge no inició o no sincronizó la versión esperada.");
}

function sample(node, seq, { version, interval_ms }) {
  return JSON.stringify({
    node_id: node, seq, timestamp: null, value: seq % 2, rssi: -55,
    extensions: { pir_simulated: true, pir_source: "sequence_parity", config_version: version, interval_ms },
  });
}

async function config(id, expected) {
  const [status, body] = await call(id, configPath);
  if (status === 503) return false;
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.meta.api_version, "v1");
  assert.equal(body.data.node_id, id);
  return body.data.version === expected.version && body.data.interval_ms === expected.interval_ms;
}

async function ack(id, body, expected, seq) {
  const [status, receipt] = await call(id, postPath, body);
  assert.equal(status, expected);
  if (expected < 300) {
    assert.equal(receipt.ok, true);
    assert.equal(receipt.meta.api_version, "v1");
    assert.equal(receipt.data.node_id, id);
    assert.equal(receipt.data.seq, seq);
  }
}

try {
  await new Promise((resolve, reject) => {
    fixture.once("error", reject);
    fixture.listen(0, "127.0.0.1", resolve);
  });
  edge = spawn("dotnet", [edgeDll], {
    cwd: dirname(edgeDll), windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    env: {
      ...process.env, Edge__DatabasePath: join(work, "edge.sqlite"),
      Edge__Delivery__Enabled: "false", Edge__ConfigurationSync__Enabled: "true",
      Edge__Delivery__BackendUrl: "http://127.0.0.1:" + fixture.address().port,
      Edge__ConfigurationSync__PollMilliseconds: "200",
      "Edge__Nodes__esp32-02": bearer.get(ids[0]), "Edge__Nodes__esp32-03": bearer.get(ids[1]),
      Kestrel__Endpoints__Probe__Url: "https://127.0.0.1:0",
      Kestrel__Endpoints__Probe__Certificate__Path: resolve(pfx),
      Kestrel__Endpoints__Probe__Certificate__Password: password,
    },
  });
  let exited = false;
  closed = new Promise(resolve => {
    edge.once("error", () => { exited = true; resolve(); });
    edge.once("close", () => { exited = true; resolve(); });
  });
  let output = "";
  edge.stdout.setEncoding("utf8");
  edge.stdout.on("data", chunk => {
    output = (output + chunk).slice(-4000);
    port ??= Number(/Now listening on: https:\/\/127\.0\.0\.1:(\d+)/.exec(output)?.[1]) || undefined;
  });
  await until(() => {
    assert(!exited, "Edge no pudo iniciar en HTTPS.");
    return port;
  });
  const previous = desired;
  for (const id of ids) {
    await until(() => config(id, previous));
    await ack(id, sample(id, 0, previous), 201, 0);
  }
  desired = { version: 1, interval_ms: 2000 };
  for (const id of ids) {
    await until(() => config(id, desired));
    await ack(id, sample(id, 0, previous), 200, 0);
    await ack(id, sample(id, 0, desired), 409);
    await ack(id, sample(id, 1, desired), 201, 1);
  }
  await ack(ids[1], sample(ids[0], 2, desired), 403);
  const [upper] = await call(ids[0], configPath, null, { headers: { Authorization: "Bearer " + bearer.get(ids[0]).toUpperCase() } });
  assert.equal(upper, 401);
  await assert.rejects(call(ids[0], configPath, null, { servername: "otro.lab.test" }), { code: "ERR_TLS_CERT_ALTNAME_INVALID" });
  await assert.rejects(call(ids[0], configPath, null, { ca: undefined }), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
  console.log("OK: Edge real por HTTPS, GET 0/5000 y 1/2000, POST 201/200/409 y rechazos de identidad, token, SAN y CA");
} finally {
  if (edge?.pid && edge.exitCode === null) edge.kill();
  if (closed) await closed;
  await new Promise(resolve => {
    fixture.close(resolve);
    fixture.closeAllConnections();
  });
  const target = await realpath(work);
  assert.equal(relative(await realpath(tmpdir()), target), basename(target));
  assert.match(basename(target), /^lab3-fw-edge-[A-Za-z0-9]{6}$/);
  await rm(target, { recursive: true, maxRetries: 6, retryDelay: 100 });
}
