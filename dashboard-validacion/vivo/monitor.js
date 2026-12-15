"use strict";

(() => {
  const id = name => document.getElementById(name);
  const svgNs = "http://www.w3.org/2000/svg";
  const format = new Intl.NumberFormat("es-CO", { maximumFractionDigits: 2 });
  const time = new Intl.DateTimeFormat("es-CO", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZone: "UTC" });
  const number = value => Number.isFinite(value) ? format.format(value) : "Sin medición";
  const utc = value => Number.isFinite(value) ? time.format(value) : "—";
  const values = (value, unit) => Number.isFinite(value) ? number(value) + (unit ? " " + unit : "") : "Sin medición";
  const sourceNames = { ok: "Disponible", waiting: "En espera", partial: "Parcial", unavailable: "Interrumpida", stale: "Desactualizada" };
  const modeNames = { individual: "Individual", batch: "Por lotes" };
  const recoveryNames = { open: "Corte abierto", recovering: "Restablecida", closed: "Cohorte cerrada", incomplete: "Cobertura incompleta" };
  const charts = [
    { title: "Recepción y entrega confirmada", unit: "muestras/s", data: "sqlSeries", empty: "Esperando 10 s de cobertura SQLite",
      series: [["receptionRate", "Aceptadas en Edge", "green"], ["deliveryRate", "Confirmadas en Edge", "blue", true]] },
    { title: "Cola de sincronización", unit: "muestras", data: "sqlSeries", empty: "SQLite sin medición",
      series: [["pending", "Pendientes", "yellow"], ["sending", "En envío", "blue", true], ["failed", "Fallidas persistidas", "red"]] },
    { title: "Latencia de recepción y entrega", unit: "ms", data: "sqlSeries", empty: "Sin duraciones internas en la ventana",
      series: [["deliveryP50", "En Edge · p50", "blue"], ["deliveryP95", "En Edge · p95", "muted", true], ["unavailable", "Recepción desde emisor · sin fuente", "green"]] },
    { title: "Tráfico hacia backend", unit: "B/s", data: "trafficSeries", empty: "Sin eventos con hora verificable para calcular B/s",
      series: [["bodyRate", "Cuerpo HTTP preparado", "blue"], ["unavailable", "Captura de red · sin fuente", "muted", true]] }
  ];
  let model = null, latest = null, paused = false, tab = "live", hover = null, activeChart = null;
  let chartViews = [];
  let statusMessage = "";
  let runs = { active: null, finished: [] };

  function el(tag, className, text) {
    const item = document.createElement(tag);
    if (className) item.className = className;
    if (text !== undefined) item.textContent = text;
    return item;
  }

  function svg(tag, attributes = {}, content) {
    const item = document.createElementNS(svgNs, tag);
    for (const [key, value] of Object.entries(attributes)) item.setAttribute(key, value);
    if (content !== undefined) item.textContent = content;
    return item;
  }

  function alert(text) {
    statusMessage = text;
    id("message").textContent = text;
    id("message").hidden = !text;
  }

  async function api(path, data) {
    const response = await fetch(path, data === undefined ? { cache: "no-store" } : {
      method: "POST", headers: { "Content-Type": "application/json", "X-Lab3-Monitor": "local" },
      body: JSON.stringify(data)
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error ?? "La solicitud al recolector falló.");
    return payload;
  }

  function connection(state, label) {
    const chip = id("connection");
    chip.dataset.state = state;
    chip.replaceChildren(el("i"), document.createTextNode(label));
  }

  function effectiveState(detail, now, maximumAge) {
    return detail.state === "ok" && Number.isFinite(detail.acquiredAt) && now - detail.acquiredAt > maximumAge
      ? "stale" : detail.state;
  }

  function source(detail, name, now, maximumAge) {
    const age = detail.acquiredAt === null ? "sin lectura" : "hace " + number(Math.max(0, (now - detail.acquiredAt) / 1000)) + " s";
    const item = el("span", "chip");
    item.dataset.state = effectiveState(detail, now, maximumAge);
    item.title = detail.detail + " Último intento " + utc(detail.attemptedAt) + " UTC · Coste " + values(detail.costMs, "ms");
    item.append(el("i"), document.createTextNode(name + " · " + sourceNames[item.dataset.state] + " · " + age));
    return item;
  }

  function renderStatus(data) {
    const mode = id("mode");
    mode.hidden = data.mode === "live";
    mode.textContent = "Entorno aislado · Datos de prueba sin validez como adquisición física";
    const complete = effectiveState(data.sqlite, data.now, 5000) === "ok" && effectiveState(data.log, data.now, 3500) === "ok";
    connection(complete ? "ok" : "partial", paused ? "Vista pausada" : complete ? "Adquiriendo" : "Fuentes parciales");
    id("sources").replaceChildren(source(data.sqlite, "SQLite", data.now, 5000), source(data.log, "Registro Edge", data.now, 3500));
    id("clock").textContent = "Adquisición " + utc(data.sqlite.acquiredAt) + " UTC · Refresco visual " +
      utc(Date.now()) + " UTC · Ventana al " + utc(model?.now) + " UTC";
    id("clock").title = "La antigüedad de cada fuente se calcula desde su última lectura válida.";
    if (data.warning && !statusMessage) alert(data.warning);
    if (data.journalDropped > 0 && !statusMessage) alert("El registro local omitió " + data.journalDropped + " entradas por saturación.");
  }

  function populateNodes(nodes) {
    const select = id("node");
    if (nodes.join("\n") === [...select.options].slice(1).map(option => option.value).join("\n")) return;
    const before = select.value;
    select.replaceChildren(new Option("Todos", ""), ...nodes.map(node => new Option(node, node)));
    select.value = nodes.includes(before) ? before : "";
  }

  async function refresh() {
    try {
      const query = new URLSearchParams({ seconds: id("range").value });
      if (id("node").value) query.set("node", id("node").value);
      const data = await api("/api/sesion?" + query);
      latest = data;
      if (!paused) {
        model = data;
        populateNodes(data.nodes);
        renderMonitor(data);
      }
      renderStatus(data);
      if (tab === "comparison") await refreshRuns();
    } catch (error) {
      connection("unavailable", "Recolector inaccesible");
      if (!model && !statusMessage) alert("No se pudo leer el recolector local. " + error.message);
    } finally {
      setTimeout(refresh, 1000);
    }
  }

  function spark(rows, field, tone) {
    const series = rows.slice(-30).map(point => point[field]);
    const valid = series.filter(Number.isFinite);
    if (valid.length < 3 || Math.min(...valid) === Math.max(...valid)) return null;
    const graph = svg("svg", { viewBox: "0 0 200 32", preserveAspectRatio: "none", class: "spark tone-" + tone, "aria-hidden": "true" });
    const max = Math.max(...valid);
    const path = segments(series.map((y, x) => ({ x, y })), "y", 1).map(slice =>
      slice.map(({ x, y }, index) => (index ? "L" : "M") + (200 * x / (series.length - 1)).toFixed(1) +
        " " + (31 - 28 * y / max).toFixed(1)).join("")).join("");
    graph.append(svg("path", { class: "line", d: path }));
    return graph;
  }

  function stat(title, value, unit, detail, tone, trend) {
    const panel = el("article", "panel stat tone-" + tone);
    panel.append(el("h2", "", title));
    const numeric = Number.isFinite(value);
    const strong = el("strong", numeric ? "" : "missing", number(value));
    if (numeric && unit) strong.append(el("small", "", unit));
    panel.append(strong, el("p", "stat-note", detail));
    if (trend) panel.append(trend);
    return panel;
  }

  function renderMonitor(data) {
    const sqliteState = effectiveState(data.sqlite, data.now, 5000);
    const sqliteOld = sqliteState === "unavailable" || sqliteState === "stale";
    const sqlPoint = sqliteOld ? null : data.lastSqlite;
    const queue = data.lastSqlite;
    const pending = queue?.pending;
    const recovery = data.recovery;
    const bodyRate = effectiveState(data.log, data.now, 3500) === "ok" ? data.lastTraffic?.bodyRate : null;
    const bytes = data.counters.preparedBytes;
    const bodyIsRate = Number.isFinite(bodyRate);
    const age = stamp => Number.isFinite(stamp) ? "Lectura " + utc(stamp) + " UTC" : "SQLite sin lectura";
    id("stats").replaceChildren(
      stat("Tasa de recepción", sqlPoint?.receptionRate, "muestras/s", "Originales durables · 10 s", "green",
        spark(data.sqlSeries, "receptionRate", "green")),
      stat("Tasa de entrega", sqlPoint?.deliveryRate, "muestras/s", "Confirmadas en Edge · 10 s", "blue",
        spark(data.sqlSeries, "deliveryRate", "blue")),
      stat("Mensajes pendientes", Number.isFinite(pending) ? pending + queue.sending : null, "muestras",
        sqliteOld ? "Última cola persistida · " + age(queue?.acquiredAt) : "Pendientes + en envío", "yellow",
        spark(data.sqlSeries.map(point => ({ pending: Number.isFinite(point.pending) ? point.pending + point.sending : null })),
          "pending", "yellow")),
      stat("Latencia de recepción", data.producer?.p95, "ms", data.producer?.count
        ? "Simulador → acuse Edge · p95 · " + data.producer.count + " acuses" : "Simulador → acuse durable de Edge", "green"),
      stat("Tráfico hacia backend", data.network?.bytes ?? (bodyIsRate ? bodyRate : bytes), !data.network && bodyIsRate ? "B/s" : "B",
        data.network ? "IPv4 Edge → backend · " + data.network.packets + " paquetes" :
        bodyIsRate ? "Cuerpo HTTP preparado · 10 s" : data.trafficClock === "read" || data.trafficClock === "mixed"
          ? "Cuerpo HTTP preparado · hora de lectura" : "Cuerpo HTTP preparado · acumulado observado", "blue",
        spark(data.trafficSeries, "bodyRate", "blue")),
      stat("Recuperación", recovery?.percent, "%", recovery
        ? recovery.confirmed + " de " + recovery.eligible + " · " + recoveryNames[recovery.state] +
          (recovery.cutoff ? " · " + utc(recovery.cutoff) + " UTC" : "") : "Sin cohorte experimental", "green")
    );
    const focused = chartViews.findIndex(chart => chart.holder === document.activeElement);
    const heldCursor = hover;
    const heldChart = activeChart;
    chartViews = charts.map(definition => plot(definition, data));
    id("charts").replaceChildren(...chartViews.map(chart => chart.panel));
    if (focused >= 0) {
      chartViews[focused].holder.focus({ preventScroll: true });
      hover = heldCursor;
      activeChart = heldChart;
    }
    updateHover();
    const c = data.counters;
    id("counters").replaceChildren(
      counter("POST iniciados", number(c.posts), "blue", "Edge · desde " + utc(data.counterBaseline) + " UTC"),
      counter("Duplicados · Edge", number(c.duplicates), "yellow", "Acuses 200 por carga idéntica observados en el origen"),
      counter("Conflictos", Number.isFinite(c.conflicts) || Number.isFinite(c.backendConflicts)
        ? "Edge " + (c.conflicts ?? "—") + " / backend " + (c.backendConflicts ?? "—") : "Sin medición", "yellow",
      "Conflictos de ingesta y rechazos conflictivos de entrega observados en sus propias fronteras"),
      counter("Errores", Number.isFinite(c.errors) || Number.isFinite(c.storageErrors)
        ? "Entrega " + (c.errors ?? "—") + " / SQLite " + (c.storageErrors ?? "—") : "Sin medición", "red",
      "Errores observados por muestra. Los conflictos se muestran por separado.")
    );
    id("windows-age").textContent = age(data.sqlite.acquiredAt);
    const rows = data.windows.map(window => {
      const row = el("tr");
      const fields = [window.node, utc(window.start) + "–" + utc(window.end) + " UTC", number(window.total),
        values(window.ratio * 100, "%"), values(window.threshold, "%"), window.detected ? "Detectado" : "Sin detección"];
      fields.forEach((value, index) => row.append(el("td", index === 5 && window.detected ? "warning" : "", value)));
      return row;
    });
    if (!rows.length) {
      const row = el("tr"), cell = el("td", "missing", "Sin ventanas procesadas disponibles");
      cell.colSpan = 6;
      row.append(cell);
      rows.push(row);
    }
    id("windows").replaceChildren(...rows);
    const orderRows = (data.orders ?? []).map(order => {
      const row = el("tr");
      const elapsed = start => Number.isFinite(order.convergedAt) && Number.isFinite(start) && order.convergedAt >= start
        ? values(order.convergedAt - start, "ms") : "Sin medición";
      [order.node, number(order.version), values(order.intervalMs, "ms"), elapsed(order.acceptedAt), elapsed(order.ackAt)]
        .forEach(value => row.append(el("td", "", value)));
      return row;
    });
    if (!orderRows.length) {
      const row = el("tr"), cell = el("td", "missing", "Sin órdenes observadas");
      cell.colSpan = 5;
      row.append(cell);
      orderRows.push(row);
    }
    id("orders").replaceChildren(...orderRows);
  }

  function counter(title, value, tone, detail) {
    const panel = el("article", "panel counter tone-" + tone);
    panel.title = detail;
    panel.append(el("h2", "", title), el("strong", value === "Sin medición" ? "missing" : "", value));
    return panel;
  }

  function segments(points, field, maxGap) {
    const result = [];
    let current = [];
    for (const point of points) {
      if (!Number.isFinite(point[field]) || (current.length && point.x - current.at(-1).x > maxGap)) {
        if (current.length) result.push(current);
        current = [];
      }
      if (Number.isFinite(point[field])) current.push(point);
    }
    if (current.length) result.push(current);
    return result;
  }

  function compact(points, field, from, to) {
    if (points.length < 1600) return points;
    const buckets = new Map();
    for (const point of points) {
      const index = Math.floor((point.x - from) / (to - from) * 720);
      const bucket = buckets.get(index);
      if (!bucket) buckets.set(index, { first: point, last: point, min: point, max: point, gap: null });
      else {
        bucket.last = point;
        if (!Number.isFinite(point[field])) bucket.gap ??= point;
        else {
          if (!Number.isFinite(bucket.min[field]) || point[field] < bucket.min[field]) bucket.min = point;
          if (!Number.isFinite(bucket.max[field]) || point[field] > bucket.max[field]) bucket.max = point;
        }
      }
    }
    return [...buckets.values()].flatMap(bucket => [...new Set(Object.values(bucket).filter(Boolean))].sort((a, b) => a.x - b.x));
  }

  function plot(definition, data) {
    const panel = el("section", "panel chart");
    const head = el("header");
    head.append(el("h2", "", definition.title), el("span", "", definition.unit + " · UTC"));
    const holder = el("div", "plot");
    holder.tabIndex = 0;
    holder.setAttribute("aria-label", definition.title + ". Usa flechas para consultar el cursor.");
    const from = data.from, to = Math.max(from + 1, data.now);
    const w = 820, h = 178, left = 58, right = 801, bottom = 149, top = 15;
    const toX = timestamp => left + (timestamp - from) / (to - from) * (right - left);
    const all = data[definition.data].map(row => ({ ...row, x: row.at }));
    let max = 0, hasData = false;
    for (const [field] of definition.series) {
      for (const point of all) if (Number.isFinite(point[field])) {
        hasData = true;
        max = Math.max(max, point[field]);
      }
    }
    const power = 10 ** Math.floor(Math.log10(max || 1));
    max = max ? Math.ceil(max / power * 2) * power / 2 : 1;
    const toY = value => bottom - (bottom - top) * value / max;
    const graph = svg("svg", { viewBox: "0 0 " + w + " " + h, preserveAspectRatio: "none", role: "img",
      "aria-label": definition.title + " en " + definition.unit });
    graph.append(svg("text", { x: left, y: 11, class: "unit" }, definition.unit));
    for (let tick = 0; tick <= 4; tick++) {
      const value = tick * max / 4, y = toY(value), at = from + tick * (to - from) / 4, x = toX(at);
      graph.append(svg("line", { class: "grid", x1: left, x2: right, y1: y, y2: y }),
        svg("text", { x: left - 7, y: y + 4, "text-anchor": "end" }, hasData ? number(value) : "—"),
        svg("line", { class: "grid", x1: x, x2: x, y1: top, y2: bottom }),
        svg("text", { x, y: h - 9, "text-anchor": tick === 4 ? "end" : tick === 0 ? "start" : "middle" }, utc(at)));
    }
    for (const [field, , tone, dashed] of definition.series) {
      const path = [];
      const gap = definition.data === "trafficSeries" ? 2400 : 4500;
      for (const slice of segments(compact(all, field, from, to), field, all.length >= 1600 ? Math.max(gap, (to - from) / 500) : gap)) {
        const line = slice.map((point, i) => (i ? "L" : "M") + toX(point.x).toFixed(1) + " " + toY(point[field]).toFixed(1)).join("");
        if (slice.length > 1) {
          graph.append(svg("path", { class: "fill tone-" + tone,
            d: line + "L" + toX(slice.at(-1).x) + " " + bottom + "L" + toX(slice[0].x) + " " + bottom + "Z" }));
          path.push(line);
        } else {
          graph.append(svg("circle", { cx: toX(slice[0].x), cy: toY(slice[0][field]), r: 2.4, fill: "var(--" + tone + ")" }));
        }
      }
      if (path.length) graph.append(svg("path", { class: "line tone-" + tone + (dashed ? " line-dashed" : ""), d: path.join("") }));
    }
    for (const mark of data.marks) {
      const x = toX(mark.at);
      const marker = svg("line", { x1: x, x2: x, y1: top, y2: bottom, class: "marker" });
      marker.append(svg("title", {}, mark.label + " · " + utc(mark.at) + " UTC"));
      graph.append(marker);
    }
    const cursor = svg("line", { y1: top, y2: bottom, class: "cursor", visibility: "hidden" });
    graph.append(cursor);
    const tip = el("div", "tooltip");
    tip.hidden = true;
    holder.append(graph, tip);
    if (!hasData) holder.append(el("div", "plot-empty", definition.empty));
    holder.addEventListener("pointermove", event => {
      const box = graph.getBoundingClientRect();
      const x = (event.clientX - box.left) * w / box.width;
      hover = from + Math.max(0, Math.min(1, (x - left) / (right - left))) * (to - from);
      activeChart = definition.title;
      updateHover();
    });
    holder.addEventListener("pointerleave", () => { hover = null; updateHover(); });
    holder.addEventListener("blur", () => { hover = null; updateHover(); });
    holder.addEventListener("keydown", event => {
      if (!["ArrowLeft", "ArrowRight", "Escape"].includes(event.key)) return;
      event.preventDefault();
      hover = event.key === "Escape" ? null : Math.max(from, Math.min(to, (hover ?? to) + (event.key === "ArrowLeft" ? -2000 : 2000)));
      activeChart = definition.title;
      updateHover();
    });
    const legend = el("div", "legend");
    for (const [, label, tone, dashed] of definition.series) {
      const item = el("span");
      item.append(el("i", "tone-" + tone + (dashed ? " dashed" : "")), document.createTextNode(label));
      legend.append(item);
    }
    panel.append(head, holder, legend);
    return { panel, definition, cursor, tip, toX, all, data, from, to, holder };
  }

  function updateHover() {
    for (const chart of chartViews) {
      const show = hover !== null && hover >= chart.from && hover <= chart.to;
      chart.cursor.setAttribute("visibility", show ? "visible" : "hidden");
      chart.tip.hidden = !show || activeChart !== chart.definition.title;
      if (!show) continue;
      const x = chart.toX(hover);
      chart.cursor.setAttribute("x1", x);
      chart.cursor.setAttribute("x2", x);
      const closest = chart.all.reduce((best, row) => !best || Math.abs(row.x - hover) < Math.abs(best.x - hover) ? row : best, null);
      const maximumDistance = chart.definition.data === "trafficSeries" ? 1300 : 2500;
      const current = closest && Math.abs(closest.x - hover) <= maximumDistance ? closest : null;
      chart.tip.replaceChildren(el("b", "", utc(hover) + " UTC"));
      for (const [field, label] of chart.definition.series) chart.tip.append(el("span", "", label + " · " + values(current?.[field], chart.definition.unit)));
      for (const mark of chart.data.marks.filter(item => Math.abs(item.at - hover) <= maximumDistance)) {
        chart.tip.append(el("span", "warning", utc(mark.at) + " · " + mark.label));
      }
    }
  }

  async function refreshRuns() {
    runs = await api("/api/corridas");
    renderRuns();
  }

  function renderRuns() {
    id("run-active").textContent = runs.active ? "En registro hasta " + utc(runs.active.end) + " UTC" : "";
    id("run-form").querySelector("button").disabled = !!runs.active;
    for (const [key, select] of [["individual", id("run-individual")], ["batch", id("run-batch")]]) {
      const list = runs.finished.filter(run => run.plan.mode === key);
      const selected = select.value;
      if ([...select.options].slice(1).map(option => option.value).join() !== list.map(run => run.plan.id).join() || !select.options.length) {
        select.replaceChildren(new Option("Seleccionar corrida", ""), ...list.map(item =>
          new Option(item.plan.label + (item.plan.origin !== "live" ? " · Aislada" : ""), item.plan.id)));
        select.value = list.some(run => run.plan.id === selected) ? selected : "";
      }
    }
    const a = runs.finished.find(row => row.plan.id === id("run-individual").value);
    const b = runs.finished.find(row => row.plan.id === id("run-batch").value);
    const holder = id("pair-result");
    holder.replaceChildren();
    if (!a || !b) {
      holder.append(el("p", "missing", "Selecciona dos corridas cerradas para comparar sus mediciones."));
      return;
    }
    const checks = [["conditions", "Condiciones"], ["inputSha256", "Huella de originales"], ["seconds", "Duración"], ["origin", "Procedencia"]];
    const different = checks.filter(([field]) => a.plan[field] !== b.plan[field]).map(([, label]) => label);
    if (a.modeMatches === false || b.modeMatches === false) different.push("Modo observado");
    if (different.length) {
      holder.append(el("p", "warning", "Corridas incompatibles. Diferencias en " + different.join(", ") + "."));
      return;
    }
    holder.append(el("p", a.plan.origin === "live" ? "missing" : "warning",
      "Ventana " + a.plan.seconds + " s · " + a.plan.conditions +
      (a.plan.origin !== "live" ? " · Entorno aislado sin validez física" : "")));
    holder.append(bars("POST iniciados en Edge", a.requests, b.requests, "solicitudes", true),
      bars("Cuerpo HTTP preparado en Edge", a.bodyBytes, b.bodyBytes, "B", true),
      bars("Latencia interna de entrega · p50", a.deliveryP50, b.deliveryP50, "ms", false),
      bars("Latencia interna de entrega · p95", a.deliveryP95, b.deliveryP95, "ms", false),
      bars("Originales confirmados en Edge al cierre", a.confirmed, b.confirmed, "muestras", false));
    holder.append(el("p", "missing", "Aceptados · Individual " + number(a.accepted) + " / lotes " + number(b.accepted) +
      ". Observaciones de latencia · Individual " + number(a.deliveryCount) + " / lotes " + number(b.deliveryCount) + "."));
    holder.append(el("p", "missing", "Tráfico de red y cotejo de conservación en MariaDB · Sin medición."));
    for (const run of [a, b]) if (run.notes.length) holder.append(el("p", "warning", modeNames[run.plan.mode] + " · " + run.notes.join(" ")));
  }

  function bars(title, individual, batch, unit, showDifference) {
    const wrapper = el("section", "bar-pair");
    wrapper.append(el("h2", "", title));
    const max = Math.max(1, individual ?? 0, batch ?? 0);
    [["Individual", individual], ["Por lotes", batch]].forEach(([label, value]) => {
      const row = el("div", "bar-row");
      const chart = Number.isFinite(value) ? el("progress") : el("span", "missing", "—");
      if (Number.isFinite(value)) { chart.max = max; chart.value = value; chart.setAttribute("aria-label", label + " · " + title); }
      row.append(el("span", "", label), chart, el("span", "", values(value, unit)));
      wrapper.append(row);
    });
    if (showDifference) {
      const difference = Number.isFinite(individual) && individual > 0 && Number.isFinite(batch)
        ? 100 * ((individual - batch) / individual) : null;
      wrapper.append(el("p", difference < 0 ? "warning" : "missing", difference === null ? "Variación sin medición" :
        difference === 0 ? "Sin variación" : values(Math.abs(difference), "%") + (difference < 0 ? " de aumento" : " de reducción")));
    }
    return wrapper;
  }

  function changeTab(next) {
    tab = next;
    id("live").hidden = tab !== "live";
    id("comparison").hidden = tab !== "comparison";
    for (const key of ["live", "compare"]) {
      if (tab === key) id("tab-" + key).setAttribute("aria-current", "page");
      else id("tab-" + key).removeAttribute("aria-current");
    }
    if (tab === "compare") refreshRuns().catch(error => alert(error.message));
  }

  id("tab-live").addEventListener("click", () => changeTab("live"));
  id("tab-compare").addEventListener("click", () => changeTab("compare"));
  id("run-individual").addEventListener("change", renderRuns);
  id("run-batch").addEventListener("change", renderRuns);
  id("pause").addEventListener("click", () => {
    paused = !paused;
    id("pause").setAttribute("aria-pressed", String(paused));
    id("pause").textContent = paused ? "Reanudar vista" : "Pausar vista";
    id("node").disabled = id("range").disabled = paused;
    if (latest) {
      if (!paused) { model = latest; renderMonitor(model); }
      renderStatus(latest);
    }
  });
  id("fullscreen").addEventListener("click", async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch { alert("El navegador no pudo activar la pantalla completa."); }
  });
  document.addEventListener("fullscreenchange", () => id("fullscreen").setAttribute("aria-pressed", String(!!document.fullscreenElement)));
  const eventDialog = id("event-dialog");
  id("mark").addEventListener("click", () => eventDialog.showModal());
  id("cancel-mark").addEventListener("click", () => eventDialog.close());
  id("event-form").addEventListener("submit", async event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      await api("/api/eventos", { kind: form.get("kind"), label: form.get("label"), node: form.get("kind") === "note" ? id("node").value || null : null });
      alert("");
      eventDialog.close();
      id("event-form").reset();
    } catch (error) {
      eventDialog.close();
      alert(error.message);
    }
  });
  id("reset").addEventListener("click", async () => {
    try { await api("/api/reiniciar-contadores", {}); alert("Se abrió una nueva línea base para los contadores."); }
    catch (error) { alert(error.message); }
  });
  id("run-form").addEventListener("submit", async event => {
    event.preventDefault();
    const record = Object.fromEntries(new FormData(event.currentTarget));
    record.seconds = Number(record.seconds);
    try { await api("/api/corridas", record); alert(""); await refreshRuns(); }
    catch (error) { alert(error.message); }
  });
  refresh();
})();
