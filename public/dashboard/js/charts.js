/**
 * charts.js - Motor de renderizado de gráficas con Canvas nativo
 * Visualiza historial de PIR (0/1 estado digital/escalonado) y RSSI (dBm señal Wi-Fi)
 */

const TelemetryCharts = (() => {
    let pirCanvas = null;
    let rssiCanvas = null;
    let currentData = [];

    function init(pirCanvasId, rssiCanvasId) {
        pirCanvas = document.getElementById(pirCanvasId);
        rssiCanvas = document.getElementById(rssiCanvasId);

        window.addEventListener('resize', debounce(() => {
            if (currentData.length > 0) {
                render(currentData);
            }
        }, 150));
    }

    function debounce(fn, ms) {
        let timer;
        return (...args) => {
            clearTimeout(timer);
            timer = setTimeout(() => fn(...args), ms);
        };
    }

    function formatTimeLabel(isoStrOrTs) {
        if (!isoStrOrTs) return '--:--';
        try {
            const d = typeof isoStrOrTs === 'number'
                ? new Date(isoStrOrTs * 1000)
                : new Date(isoStrOrTs);
            if (isNaN(d.getTime())) return String(isoStrOrTs);
            const hh = String(d.getHours()).padStart(2, '0');
            const mm = String(d.getMinutes()).padStart(2, '0');
            const ss = String(d.getSeconds()).padStart(2, '0');
            return `${hh}:${mm}:${ss}`;
        } catch {
            return String(isoStrOrTs);
        }
    }

    function render(telemetryList) {
        currentData = Array.isArray(telemetryList) ? [...telemetryList] : [];
        renderPirChart(currentData);
        renderRssiChart(currentData);
        updateTelemetryStats(currentData);
    }

    function setupCanvas(canvas) {
        if (!canvas) return null;
        const rect = canvas.getBoundingClientRect();
        const dpr = window.devicePixelRatio || 1;
        const width = Math.max(rect.width, 320);
        const height = Math.max(rect.height, 180);

        canvas.width = width * dpr;
        canvas.height = height * dpr;

        const ctx = canvas.getContext('2d');
        ctx.scale(dpr, dpr);
        return { ctx, width, height };
    }

    function drawEmpty(ctx, width, height, message) {
        ctx.clearRect(0, 0, width, height);
        ctx.fillStyle = '#64748b';
        ctx.font = '13px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(message || 'No hay datos de telemetría disponibles', width / 2, height / 2);
    }

    /**
     * Gráfica PIR: Onda digital / escalonada (0: Inactivo, 1: Movimiento)
     */
    function renderPirChart(data) {
        if (!pirCanvas) return;
        const res = setupCanvas(pirCanvas);
        if (!res) return;
        const { ctx, width, height } = res;

        if (!data || data.length === 0) {
            drawEmpty(ctx, width, height, 'Sin registros de telemetría PIR');
            return;
        }

        const padding = { top: 25, right: 30, bottom: 35, left: 80 };
        const chartW = width - padding.left - padding.right;
        const chartH = height - padding.top - padding.bottom;

        ctx.clearRect(0, 0, width, height);

        // Fondo y cuadrícula
        const y0 = padding.top + chartH; // Nivel 0
        const y1 = padding.top;          // Nivel 1

        ctx.strokeStyle = '#334155';
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 4]);

        // Línea nivel 0
        ctx.beginPath();
        ctx.moveTo(padding.left, y0);
        ctx.lineTo(padding.left + chartW, y0);
        ctx.stroke();

        // Línea nivel 1
        ctx.beginPath();
        ctx.moveTo(padding.left, y1);
        ctx.lineTo(padding.left + chartW, y1);
        ctx.stroke();

        ctx.setLineDash([]);

        // Etiquetas Y
        ctx.fillStyle = '#94a3b8';
        ctx.font = '11px system-ui, sans-serif';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.fillText('0 (Inactivo)', padding.left - 10, y0);
        ctx.fillText('1 (Movimiento)', padding.left - 10, y1);

        // Mapeo X por puntos
        const points = data.map((item, idx) => {
            const x = data.length === 1
                ? padding.left + chartW / 2
                : padding.left + (idx / (data.length - 1)) * chartW;
            const val = Number(item.value) >= 0.5 ? 1 : 0;
            const y = val === 1 ? y1 : y0;
            return { x, y, val, item };
        });

        // Dibujar forma escalonada (Digital waveform)
        if (points.length > 0) {
            // Área rellena cuando está en 1
            ctx.beginPath();
            ctx.moveTo(points[0].x, y0);
            ctx.lineTo(points[0].x, points[0].y);

            for (let i = 1; i < points.length; i++) {
                const prev = points[i - 1];
                const curr = points[i];
                // Paso horizontal hasta la nueva x, luego salto vertical
                ctx.lineTo(curr.x, prev.y);
                ctx.lineTo(curr.x, curr.y);
            }
            ctx.lineTo(points[points.length - 1].x, y0);
            ctx.closePath();

            const grad = ctx.createLinearGradient(0, y1, 0, y0);
            grad.addColorStop(0, 'rgba(16, 185, 129, 0.35)');
            grad.addColorStop(1, 'rgba(16, 185, 129, 0.02)');
            ctx.fillStyle = grad;
            ctx.fill();

            // Línea de trazo
            ctx.beginPath();
            ctx.moveTo(points[0].x, points[0].y);
            for (let i = 1; i < points.length; i++) {
                const prev = points[i - 1];
                const curr = points[i];
                ctx.lineTo(curr.x, prev.y);
                ctx.lineTo(curr.x, curr.y);
            }
            ctx.strokeStyle = '#10b981';
            ctx.lineWidth = 2.5;
            ctx.stroke();

            // Nodos / marcadores
            points.forEach(pt => {
                ctx.beginPath();
                ctx.arc(pt.x, pt.y, 4, 0, Math.PI * 2);
                ctx.fillStyle = pt.val === 1 ? '#10b981' : '#64748b';
                ctx.fill();
                ctx.strokeStyle = '#0f172a';
                ctx.lineWidth = 2;
                ctx.stroke();
            });
        }

        // Etiquetas X (tiempo o secuencia)
        ctx.fillStyle = '#64748b';
        ctx.font = '10px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';

        const maxLabels = Math.min(points.length, Math.floor(chartW / 70));
        const step = Math.max(1, Math.floor(points.length / maxLabels));

        for (let i = 0; i < points.length; i += step) {
            const pt = points[i];
            const label = formatTimeLabel(pt.item.received_at || pt.item.timestamp);
            ctx.fillText(label, pt.x, y0 + 8);
        }
    }

    /**
     * Gráfica RSSI: Línea analógica continua (-100 dBm a 0 dBm)
     */
    function renderRssiChart(data) {
        if (!rssiCanvas) return;
        const res = setupCanvas(rssiCanvas);
        if (!res) return;
        const { ctx, width, height } = res;

        if (!data || data.length === 0) {
            drawEmpty(ctx, width, height, 'Sin registros de señal RSSI');
            return;
        }

        const validRssi = data.filter(d => d.rssi !== null && d.rssi !== undefined && !isNaN(d.rssi));
        if (validRssi.length === 0) {
            drawEmpty(ctx, width, height, 'Los registros no contienen valores de RSSI');
            return;
        }

        const padding = { top: 25, right: 30, bottom: 35, left: 60 };
        const chartW = width - padding.left - padding.right;
        const chartH = height - padding.top - padding.bottom;

        ctx.clearRect(0, 0, width, height);

        // Rango de RSSI típico: -100 dBm a -30 dBm (o dinámico)
        let minRssi = -100;
        let maxRssi = -30;
        validRssi.forEach(d => {
            if (d.rssi < minRssi) minRssi = Math.floor(d.rssi / 5) * 5;
            if (d.rssi > maxRssi) maxRssi = Math.ceil(d.rssi / 5) * 5;
        });

        const rssiToY = (val) => {
            const clamped = Math.max(minRssi, Math.min(maxRssi, val));
            const ratio = (clamped - minRssi) / (maxRssi - minRssi);
            return padding.top + chartH - (ratio * chartH);
        };

        // Líneas guía horizontales
        const gridSteps = 4;
        ctx.strokeStyle = '#334155';
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);

        for (let i = 0; i <= gridSteps; i++) {
            const val = minRssi + (i / gridSteps) * (maxRssi - minRssi);
            const y = rssiToY(val);

            ctx.beginPath();
            ctx.moveTo(padding.left, y);
            ctx.lineTo(padding.left + chartW, y);
            ctx.stroke();

            ctx.fillStyle = '#94a3b8';
            ctx.font = '10px system-ui, sans-serif';
            ctx.textAlign = 'right';
            ctx.textBaseline = 'middle';
            ctx.fillText(`${Math.round(val)} dBm`, padding.left - 8, y);
        }
        ctx.setLineDash([]);

        // Mapeo X por puntos
        const points = data.map((item, idx) => {
            const x = data.length === 1
                ? padding.left + chartW / 2
                : padding.left + (idx / (data.length - 1)) * chartW;
            const hasVal = item.rssi !== null && item.rssi !== undefined && !isNaN(item.rssi);
            const y = hasVal ? rssiToY(Number(item.rssi)) : null;
            return { x, y, rssi: item.rssi, hasVal, item };
        });

        const plottedPoints = points.filter(p => p.hasVal);

        if (plottedPoints.length > 0) {
            // Relleno degradado
            ctx.beginPath();
            ctx.moveTo(plottedPoints[0].x, padding.top + chartH);
            plottedPoints.forEach(pt => ctx.lineTo(pt.x, pt.y));
            ctx.lineTo(plottedPoints[plottedPoints.length - 1].x, padding.top + chartH);
            ctx.closePath();

            const grad = ctx.createLinearGradient(0, padding.top, 0, padding.top + chartH);
            grad.addColorStop(0, 'rgba(56, 189, 248, 0.3)');
            grad.addColorStop(1, 'rgba(56, 189, 248, 0.01)');
            ctx.fillStyle = grad;
            ctx.fill();

            // Línea de señal
            ctx.beginPath();
            ctx.moveTo(plottedPoints[0].x, plottedPoints[0].y);
            for (let i = 1; i < plottedPoints.length; i++) {
                ctx.lineTo(plottedPoints[i].x, plottedPoints[i].y);
            }
            ctx.strokeStyle = '#38bdf8';
            ctx.lineWidth = 2.5;
            ctx.stroke();

            // Puntos
            plottedPoints.forEach(pt => {
                ctx.beginPath();
                ctx.arc(pt.x, pt.y, 3.5, 0, Math.PI * 2);
                ctx.fillStyle = '#38bdf8';
                ctx.fill();
                ctx.strokeStyle = '#0f172a';
                ctx.lineWidth = 1.5;
                ctx.stroke();
            });
        }

        // Etiquetas X
        ctx.fillStyle = '#64748b';
        ctx.font = '10px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';

        const maxLabels = Math.min(points.length, Math.floor(chartW / 70));
        const step = Math.max(1, Math.floor(points.length / maxLabels));

        for (let i = 0; i < points.length; i += step) {
            const pt = points[i];
            const label = formatTimeLabel(pt.item.received_at || pt.item.timestamp);
            ctx.fillText(label, pt.x, padding.top + chartH + 8);
        }
    }

    function updateTelemetryStats(data) {
        const pirCountEl = document.getElementById('stat-pir-motion');
        const pirLastEl = document.getElementById('stat-pir-last');
        const rssiLastEl = document.getElementById('stat-rssi-last');
        const rssiAvgEl = document.getElementById('stat-rssi-avg');

        if (!data || data.length === 0) {
            if (pirCountEl) pirCountEl.textContent = '0';
            if (pirLastEl) pirLastEl.textContent = '--';
            if (rssiLastEl) rssiLastEl.textContent = '--';
            if (rssiAvgEl) rssiAvgEl.textContent = '--';
            return;
        }

        const motions = data.filter(d => Number(d.value) >= 0.5).length;
        const latest = data[data.length - 1];

        if (pirCountEl) pirCountEl.textContent = `${motions} / ${data.length}`;
        if (pirLastEl) {
            const isMotion = Number(latest.value) >= 0.5;
            pirLastEl.innerHTML = isMotion
                ? '<span class="badge badge-success">1 - Movimiento</span>'
                : '<span class="badge badge-secondary">0 - Reposo</span>';
        }

        const validRssi = data.filter(d => d.rssi !== null && d.rssi !== undefined && !isNaN(d.rssi));
        if (validRssi.length > 0) {
            const latestRssi = latest.rssi !== null ? `${latest.rssi} dBm` : '--';
            const avgRssi = Math.round(validRssi.reduce((acc, d) => acc + Number(d.rssi), 0) / validRssi.length);
            if (rssiLastEl) rssiLastEl.textContent = latestRssi;
            if (rssiAvgEl) rssiAvgEl.textContent = `${avgRssi} dBm`;
        } else {
            if (rssiLastEl) rssiLastEl.textContent = '--';
            if (rssiAvgEl) rssiAvgEl.textContent = '--';
        }
    }

    return {
        init,
        render
    };
})();
