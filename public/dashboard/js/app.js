/**
 * app.js - Lógica principal del Dashboard IoT - Laboratorio 2
 * Gestiona estado, eventos, auto-refresco cada 5s y componentes de UI
 */

const App = (() => {
    let activeDeviceId = null;
    let autoRefreshTimer = null;
    let refreshCountdown = 5;
    let countdownInterval = null;
    let isRefreshing = false;

    // Estado de paginación de eventos
    const eventsState = {
        limit: 10,
        offset: 0,
        hasMore: false,
        totalFetched: 0
    };

    // Estado de filtros de telemetría
    const telemetryState = {
        limit: 50,
        timeField: 'received_at',
        from: null,
        to: null
    };

    function init() {
        TelemetryCharts.init('chart-pir', 'chart-rssi');
        bindEvents();

        // Verificar token al iniciar
        if (Api.hasToken()) {
            updateAuthBadge(true);
            loadDashboard();
            startAutoRefresh();
        } else {
            updateAuthBadge(false);
            openTokenModal();
        }
    }

    function bindEvents() {
        // Modal de Token
        document.getElementById('btn-open-token').addEventListener('click', openTokenModal);
        document.getElementById('btn-close-token').addEventListener('click', closeTokenModal);
        document.getElementById('form-token').addEventListener('submit', handleTokenSubmit);
        document.getElementById('btn-clear-token').addEventListener('click', handleTokenClear);

        const toggleVisBtn = document.getElementById('btn-toggle-token-visibility');
        if (toggleVisBtn) {
            toggleVisBtn.addEventListener('click', () => {
                const input = document.getElementById('input-token');
                if (input.type === 'password') {
                    input.type = 'text';
                    toggleVisBtn.textContent = '🔒';
                } else {
                    input.type = 'password';
                    toggleVisBtn.textContent = '👁️';
                }
            });
        }

        // Eventos globales de autenticación
        window.addEventListener('auth:required', () => {
            updateAuthBadge(false);
            openTokenModal('Se requiere el Token de Administrador.');
        });
        window.addEventListener('auth:unauthorized', (e) => {
            updateAuthBadge(false);
            openTokenModal('Token inválido, expirado o no autorizado (HTTP 401).');
            showToast('error', 'Token rechazado por el servidor.');
        });

        // Controles de Auto-refresco
        const autoToggle = document.getElementById('toggle-auto-refresh');
        if (autoToggle) {
            autoToggle.addEventListener('change', (e) => {
                if (e.target.checked) {
                    startAutoRefresh();
                    showToast('info', 'Auto-refresco cada 5s activado.');
                } else {
                    stopAutoRefresh();
                    showToast('info', 'Auto-refresco pausado.');
                }
            });
        }

        document.getElementById('btn-manual-refresh').addEventListener('click', () => {
            refreshAll();
            showToast('info', 'Actualizando datos...');
        });

        // Selector de dispositivo para telemetría
        document.getElementById('select-device-telemetry').addEventListener('change', (e) => {
            const val = parseInt(e.target.value, 10);
            if (!isNaN(val) && val > 0) {
                setActiveDevice(val);
            }
        });

        // Filtros de telemetría
        document.getElementById('form-telemetry-filters').addEventListener('submit', (e) => {
            e.preventDefault();
            const timeField = document.getElementById('filter-time-field').value;
            const limit = parseInt(document.getElementById('filter-telemetry-limit').value, 10);
            const fromInput = document.getElementById('filter-telemetry-from').value;
            const toInput = document.getElementById('filter-telemetry-to').value;

            telemetryState.timeField = timeField;
            telemetryState.limit = limit;
            telemetryState.from = fromInput ? Math.floor(new Date(fromInput).getTime() / 1000) : null;
            telemetryState.to = toInput ? Math.floor(new Date(toInput).getTime() / 1000) : null;

            loadTelemetry(activeDeviceId);
        });

        document.getElementById('btn-reset-telemetry-filters').addEventListener('click', () => {
            document.getElementById('form-telemetry-filters').reset();
            telemetryState.timeField = 'received_at';
            telemetryState.limit = 50;
            telemetryState.from = null;
            telemetryState.to = null;
            loadTelemetry(activeDeviceId);
        });

        // Formulario de configuración (PUT /api/v1/devices/{id}/config)
        document.getElementById('form-config').addEventListener('submit', handleConfigSubmit);

        // Filtros y paginación de eventos
        document.getElementById('form-events-filters').addEventListener('submit', (e) => {
            e.preventDefault();
            eventsState.offset = 0; // Reset a primera página al filtrar
            loadEvents();
        });

        document.getElementById('btn-reset-events-filters').addEventListener('click', () => {
            document.getElementById('form-events-filters').reset();
            eventsState.offset = 0;
            loadEvents();
        });

        document.getElementById('btn-events-prev').addEventListener('click', () => {
            if (eventsState.offset > 0) {
                eventsState.offset = Math.max(0, eventsState.offset - eventsState.limit);
                loadEvents();
            }
        });

        document.getElementById('btn-events-next').addEventListener('click', () => {
            if (eventsState.hasMore) {
                eventsState.offset += eventsState.limit;
                loadEvents();
            }
        });
    }

    // Modal de Token
    function openTokenModal(errorMsg) {
        const modal = document.getElementById('modal-token');
        const input = document.getElementById('input-token');
        const errEl = document.getElementById('token-modal-error');

        input.value = Api.getToken();
        if (errEl) {
            errEl.textContent = errorMsg || '';
            errEl.style.display = errorMsg ? 'block' : 'none';
        }
        modal.classList.add('active');
        input.focus();
    }

    function closeTokenModal() {
        document.getElementById('modal-token').classList.remove('active');
    }

    function handleTokenSubmit(e) {
        e.preventDefault();
        const input = document.getElementById('input-token');
        let token = input.value.trim().replace(/^["']|["']$/g, '');
        const errEl = document.getElementById('token-modal-error');

        if (!token) {
            errEl.textContent = 'Por favor ingrese el token de administrador.';
            errEl.style.display = 'block';
            return;
        }

        if (token.startsWith('sha256:')) {
            errEl.innerHTML = 'Has copiado el <code>token_hash</code>. Debe copiar el valor del campo <code>"token"</code> de <code>config/admin.local.json</code>.';
            errEl.style.display = 'block';
            return;
        }

        if (token.length !== 64 || !/^[0-9a-fA-F]{64}$/.test(token)) {
            errEl.textContent = 'El token debe ser una cadena hexadecimal de exactamente 64 caracteres.';
            errEl.style.display = 'block';
            return;
        }

        Api.setToken(token);
        updateAuthBadge(true);
        closeTokenModal();
        showToast('success', 'Token de Administrador guardado en sessionStorage.');
        loadDashboard();
        startAutoRefresh();
    }

    function handleTokenClear() {
        Api.clearToken();
        updateAuthBadge(false);
        document.getElementById('input-token').value = '';
        closeTokenModal();
        showToast('info', 'Sesión cerrada. Token eliminado.');
        openTokenModal('Token eliminado. Ingrese uno nuevo para continuar.');
    }

    function updateAuthBadge(isAuthenticated) {
        const badge = document.getElementById('auth-status-badge');
        if (!badge) return;
        if (isAuthenticated) {
            badge.className = 'status-indicator online';
            badge.title = 'Autenticado con token Bearer en sessionStorage';
            document.getElementById('auth-status-text').textContent = 'Admin Autenticado';
        } else {
            badge.className = 'status-indicator offline';
            badge.title = 'No autenticado';
            document.getElementById('auth-status-text').textContent = 'Sin Token';
        }
    }

    // Carga inicial y refresco general
    async function loadDashboard() {
        await loadDevices();
        await loadEvents();
    }

    async function refreshAll() {
        if (isRefreshing || !Api.hasToken()) return;
        isRefreshing = true;
        try {
            await Promise.all([
                loadDevices(true),
                activeDeviceId ? loadTelemetry(activeDeviceId, true) : Promise.resolve(),
                loadEvents(true)
            ]);
        } catch (err) {
            console.error('Error durante refresco:', err);
        } finally {
            isRefreshing = false;
        }
    }

    function startAutoRefresh() {
        stopAutoRefresh();
        refreshCountdown = 5;
        updateCountdownDisplay();

        countdownInterval = setInterval(() => {
            refreshCountdown--;
            if (refreshCountdown <= 0) {
                refreshCountdown = 5;
                refreshAll();
            }
            updateCountdownDisplay();
        }, 1000);
    }

    function stopAutoRefresh() {
        if (countdownInterval) {
            clearInterval(countdownInterval);
            countdownInterval = null;
        }
        const countdownEl = document.getElementById('auto-refresh-countdown');
        if (countdownEl) countdownEl.textContent = '';
    }

    function updateCountdownDisplay() {
        const countdownEl = document.getElementById('auto-refresh-countdown');
        if (countdownEl) countdownEl.textContent = `(${refreshCountdown}s)`;
    }

    // Dispositivos (GET /api/v1/devices)
    async function loadDevices(isSilent = false) {
        try {
            const res = await Api.getDevices({ limit: 100 });
            if (!res.ok) throw new Error(res.error?.message || 'Error cargando dispositivos');

            const devices = res.data || [];
            renderDeviceCards(devices);
            updateDeviceSelectors(devices);

            // Seleccionar automáticamente el primer dispositivo si no hay ninguno activo
            if (!activeDeviceId && devices.length > 0) {
                setActiveDevice(devices[0].id);
            }
        } catch (err) {
            if (!isSilent) {
                showToast('error', `Error al cargar dispositivos: ${err.message}`);
            }
        }
    }

    async function renderDeviceCards(devices) {
        const container = document.getElementById('device-cards-container');
        if (!container) return;

        if (devices.length === 0) {
            container.innerHTML = '<div class="empty-state">No hay dispositivos registrados en la base de datos.</div>';
            return;
        }

        // Obtener última telemetría de cada dispositivo para mostrar extensiones (PIR físico vs simulado)
        const telemetryPromises = devices.map(d =>
            Api.getDeviceTelemetry(d.id, { limit: 1 }).catch(() => null)
        );
        const telemetryResults = await Promise.all(telemetryPromises);

        let html = '';
        devices.forEach((d, idx) => {
            const telRes = telemetryResults[idx];
            const latestTel = telRes?.ok && telRes.data?.length > 0 ? telRes.data[0] : null;

            // Detección PIR físico vs simulado en extensions
            let pirModeBadge = '';
            if (latestTel && latestTel.extensions) {
                const isSimulated = latestTel.extensions.pir_simulated === true;
                pirModeBadge = isSimulated
                    ? '<span class="badge badge-warning" title="extensions.pir_simulated = true">PIR Simulado (extensions)</span>'
                    : '<span class="badge badge-info" title="extensions.pir_simulated = false / no declarado">PIR Físico</span>';
            } else {
                pirModeBadge = '<span class="badge badge-neutral">PIR: Pendiente telemetría</span>';
            }

            const isOnline = d.last_seen && (Date.now() - new Date(d.last_seen).getTime() < 300000); // 5 min
            const lastSeenStr = d.last_seen ? formatDateTime(d.last_seen) : 'Nunca';
            const isSelected = d.id === activeDeviceId ? 'selected' : '';

            const pirValueStr = latestTel
                ? (Number(latestTel.value) >= 0.5
                    ? '<span class="text-success font-bold">1 (Movimiento)</span>'
                    : '<span class="text-muted">0 (Inactivo)</span>')
                : '--';

            const rssiStr = latestTel?.rssi !== null && latestTel?.rssi !== undefined
                ? `${latestTel.rssi} dBm`
                : '--';

            html += `
                <div class="card device-card ${isSelected}" data-device-id="${d.id}" onclick="App.setActiveDevice(${d.id})">
                    <div class="device-card-header">
                        <div class="device-title">
                            <span class="status-dot ${isOnline ? 'online' : 'offline'}"></span>
                            <h4>${escapeHtml(d.name || d.node_id)}</h4>
                        </div>
                        <span class="device-id-badge">ID: ${d.id}</span>
                    </div>
                    <div class="device-card-body">
                        <div class="device-node-code"><code>${escapeHtml(d.node_id)}</code></div>
                        <div class="device-meta-row">
                            <span class="meta-label">Modo Sensor:</span>
                            <span>${pirModeBadge}</span>
                        </div>
                        <div class="device-meta-row">
                            <span class="meta-label">Último PIR:</span>
                            <span>${pirValueStr}</span>
                        </div>
                        <div class="device-meta-row">
                            <span class="meta-label">Señal RSSI:</span>
                            <span>${rssiStr}</span>
                        </div>
                        <div class="device-meta-row">
                            <span class="meta-label">Última Conexión:</span>
                            <span class="meta-val-time" title="${escapeHtml(d.last_seen || '')}">${lastSeenStr}</span>
                        </div>
                    </div>
                    <div class="device-card-footer">
                        <button class="btn btn-sm btn-outline" onclick="App.setActiveDevice(${d.id}); event.stopPropagation();">
                            ${isSelected ? '✓ Seleccionado' : 'Ver Detalles'}
                        </button>
                    </div>
                </div>
            `;
        });

        container.innerHTML = html;
    }

    function updateDeviceSelectors(devices) {
        const selectTel = document.getElementById('select-device-telemetry');
        const selectEvents = document.getElementById('filter-events-device');
        const configDeviceName = document.getElementById('config-device-name');

        if (selectTel) {
            const currentVal = selectTel.value;
            selectTel.innerHTML = devices.map(d =>
                `<option value="${d.id}">${escapeHtml(d.name)} (${escapeHtml(d.node_id)})</option>`
            ).join('');
            if (activeDeviceId) selectTel.value = activeDeviceId;
            else if (currentVal) selectTel.value = currentVal;
        }

        if (selectEvents) {
            const currentEvVal = selectEvents.value;
            selectEvents.innerHTML = '<option value="">Todos los dispositivos</option>' +
                devices.map(d => `<option value="${d.id}">[${d.id}] ${escapeHtml(d.node_id)} - ${escapeHtml(d.name)}</option>`).join('');
            if (currentEvVal) selectEvents.value = currentEvVal;
        }

        if (configDeviceName && activeDeviceId) {
            const curDev = devices.find(d => d.id === activeDeviceId);
            if (curDev) {
                configDeviceName.textContent = `${curDev.name} (${curDev.node_id}) [ID: ${curDev.id}]`;
            }
        }
    }

    function setActiveDevice(deviceId) {
        activeDeviceId = deviceId;

        // Actualizar visual de tarjetas
        document.querySelectorAll('.device-card').forEach(card => {
            const cId = parseInt(card.getAttribute('data-device-id'), 10);
            if (cId === deviceId) {
                card.classList.add('selected');
                const btn = card.querySelector('.device-card-footer button');
                if (btn) btn.textContent = '✓ Seleccionado';
            } else {
                card.classList.remove('selected');
                const btn = card.querySelector('.device-card-footer button');
                if (btn) btn.textContent = 'Ver Detalles';
            }
        });

        // Actualizar selects
        const selectTel = document.getElementById('select-device-telemetry');
        if (selectTel && selectTel.value != deviceId) {
            selectTel.value = deviceId;
        }

        const devCard = document.querySelector(`.device-card[data-device-id="${deviceId}"] h4`);
        const configDeviceName = document.getElementById('config-device-name');
        if (configDeviceName && devCard) {
            configDeviceName.textContent = `${devCard.textContent} [ID: ${deviceId}]`;
        }

        // Cargar telemetría del dispositivo activo
        loadTelemetry(deviceId);
    }

    // Telemetría e Historial (GET /api/v1/devices/{id}/telemetry)
    async function loadTelemetry(deviceId, isSilent = false) {
        if (!deviceId) return;
        try {
            const params = {
                limit: telemetryState.limit,
                time_field: telemetryState.timeField,
                from: telemetryState.from,
                to: telemetryState.to
            };

            const res = await Api.getDeviceTelemetry(deviceId, params);
            if (!res.ok) throw new Error(res.error?.message || 'Error cargando telemetría');

            const telemetry = res.data || [];
            TelemetryCharts.render(telemetry);
            renderTelemetryTable(telemetry);
        } catch (err) {
            if (!isSilent) {
                showToast('error', `Error en telemetría de dispositivo ${deviceId}: ${err.message}`);
            }
        }
    }

    function renderTelemetryTable(telemetry) {
        const tbody = document.getElementById('telemetry-table-body');
        const countEl = document.getElementById('telemetry-count');
        if (!tbody) return;

        if (countEl) countEl.textContent = `${telemetry.length} registros`;

        if (telemetry.length === 0) {
            tbody.innerHTML = '<tr><td colspan="7" class="text-center text-muted">Sin registros de telemetría para este dispositivo.</td></tr>';
            return;
        }

        // Mostrar los más recientes arriba en la tabla
        const sorted = [...telemetry].reverse();

        tbody.innerHTML = sorted.map(t => {
            const isMotion = Number(t.value) >= 0.5;
            const pirBadge = isMotion
                ? '<span class="badge badge-success">1 - Activo</span>'
                : '<span class="badge badge-secondary">0 - Reposo</span>';

            const rssiVal = t.rssi !== null ? `${t.rssi} dBm` : '<span class="text-muted">null</span>';
            const extStr = t.extensions && Object.keys(t.extensions).length > 0
                ? `<pre class="code-preview">${escapeHtml(JSON.stringify(t.extensions))}</pre>`
                : '<span class="text-muted">{}</span>';

            const pirSimulatedBadge = t.extensions?.pir_simulated === true
                ? '<span class="badge badge-warning">Simulado</span>'
                : '<span class="badge badge-info">Físico</span>';

            return `
                <tr>
                    <td>#${t.telemetry_id}</td>
                    <td><strong>${t.seq}</strong></td>
                    <td title="received_at">${formatDateTime(t.received_at)}</td>
                    <td title="timestamp">${t.timestamp ? formatDateTime(t.timestamp * 1000) : '<span class="text-muted">null</span>'}</td>
                    <td>${pirBadge}</td>
                    <td>${rssiVal}</td>
                    <td>${pirSimulatedBadge} ${extStr}</td>
                </tr>
            `;
        }).join('');
    }

    // Formulario de Configuración (PUT /api/v1/devices/{id}/config)
    async function handleConfigSubmit(e) {
        e.preventDefault();
        if (!activeDeviceId) {
            showToast('warning', 'Seleccione un dispositivo primero.');
            return;
        }

        const keyInput = document.getElementById('config-key');
        const valueInput = document.getElementById('config-value');
        const feedbackEl = document.getElementById('config-feedback');
        const submitBtn = document.getElementById('btn-submit-config');

        const key = keyInput.value.trim();
        const rawValue = valueInput.value.trim();

        if (!key) {
            showToast('warning', 'Debe especificar una clave de configuración.');
            return;
        }

        let parsedValue = rawValue;
        try {
            // Intentar parsear como JSON si corresponde
            parsedValue = JSON.parse(rawValue);
        } catch {
            // Si no es JSON estricto, tratar como cadena
            parsedValue = rawValue;
        }

        submitBtn.disabled = true;
        submitBtn.textContent = 'Guardando...';

        try {
            const res = await Api.putDeviceConfig(activeDeviceId, key, parsedValue);
            if (!res.ok) throw new Error(res.error?.message || 'Error guardando configuración');

            const data = res.data;
            showToast('success', `Configuración '${key}' persistida con éxito.`);

            if (feedbackEl) {
                feedbackEl.className = 'alert alert-success';
                feedbackEl.style.display = 'block';
                feedbackEl.innerHTML = `
                    <div class="feedback-header">
                        <strong>✓ Configuración Persistida Exitosamente</strong>
                        <span class="badge badge-success">persisted: ${data.persisted ? 'true' : 'false'}</span>
                    </div>
                    <div class="feedback-body">
                        <div><strong>Dispositivo ID:</strong> ${data.device_id}</div>
                        <div><strong>Clave:</strong> <code>${escapeHtml(data.key)}</code></div>
                        <div><strong>Valor almacenado:</strong> <code>${escapeHtml(JSON.stringify(data.value))}</code></div>
                        <div><strong>Actualizado (UTC):</strong> ${formatDateTime(data.updated_at)}</div>
                        <div class="alert-note">Aclaración: El valor queda guardado en la base de datos MariaDB (persisted: true); no se afirma entrega inmediata por red al ESP32.</div>
                    </div>
                `;
            }
        } catch (err) {
            showToast('error', `Error al persistir configuración: ${err.message}`);
            if (feedbackEl) {
                feedbackEl.className = 'alert alert-danger';
                feedbackEl.style.display = 'block';
                feedbackEl.innerHTML = `<strong>Error:</strong> ${escapeHtml(err.message)}`;
            }
        } finally {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Persistir Configuración (PUT)';
        }
    }

    // Eventos (GET /api/v1/events)
    async function loadEvents(isSilent = false) {
        try {
            const deviceId = document.getElementById('filter-events-device')?.value;
            const severity = document.getElementById('filter-events-severity')?.value;
            const type = document.getElementById('filter-events-type')?.value?.trim();
            const fromInput = document.getElementById('filter-events-from')?.value;
            const toInput = document.getElementById('filter-events-to')?.value;

            const params = {
                limit: eventsState.limit,
                offset: eventsState.offset,
                ...(deviceId ? { device_id: deviceId } : {}),
                ...(severity ? { severity } : {}),
                ...(type ? { type } : {}),
                ...(fromInput ? { from: Math.floor(new Date(fromInput).getTime() / 1000) } : {}),
                ...(toInput ? { to: Math.floor(new Date(toInput).getTime() / 1000) } : {})
            };

            const res = await Api.getEvents(params);
            if (!res.ok) throw new Error(res.error?.message || 'Error cargando eventos');

            const events = res.data || [];
            eventsState.hasMore = Boolean(res.meta?.has_more);
            eventsState.totalFetched = events.length;

            renderEventsTable(events, res.meta);
        } catch (err) {
            if (!isSilent) {
                showToast('error', `Error al cargar eventos: ${err.message}`);
            }
        }
    }

    function renderEventsTable(events, meta) {
        const tbody = document.getElementById('events-table-body');
        const prevBtn = document.getElementById('btn-events-prev');
        const nextBtn = document.getElementById('btn-events-next');
        const pageInfo = document.getElementById('events-page-info');

        if (!tbody) return;

        if (events.length === 0) {
            tbody.innerHTML = '<tr><td colspan="6" class="text-center text-muted">No se encontraron eventos registrados con los filtros aplicados.</td></tr>';
        } else {
            tbody.innerHTML = events.map(ev => {
                let severityBadge = '';
                if (ev.severity === 'error') severityBadge = '<span class="badge badge-danger">error</span>';
                else if (ev.severity === 'warning') severityBadge = '<span class="badge badge-warning">warning</span>';
                else severityBadge = '<span class="badge badge-info">info</span>';

                const detailStr = ev.detail
                    ? `<pre class="code-preview">${escapeHtml(JSON.stringify(ev.detail, null, 2))}</pre>`
                    : '<span class="text-muted">null</span>';

                return `
                    <tr>
                        <td>#${ev.id}</td>
                        <td title="timestamp">${formatDateTime(ev.timestamp)}</td>
                        <td>${ev.device_id !== null ? `[ID: ${ev.device_id}]` : '<span class="text-muted">Global</span>'}</td>
                        <td><code>${escapeHtml(ev.type)}</code></td>
                        <td>${severityBadge}</td>
                        <td>${detailStr}</td>
                    </tr>
                `;
            }).join('');
        }

        // Paginación
        if (prevBtn) prevBtn.disabled = eventsState.offset === 0;
        if (nextBtn) nextBtn.disabled = !eventsState.hasMore;
        if (pageInfo) {
            const start = events.length > 0 ? eventsState.offset + 1 : 0;
            const end = eventsState.offset + events.length;
            pageInfo.textContent = `Registros ${start}-${end} (Límite: ${eventsState.limit})`;
        }
    }

    // Utilidades de formato
    function formatDateTime(val) {
        if (!val) return '--';
        try {
            const d = typeof val === 'number' ? new Date(val) : new Date(val);
            if (isNaN(d.getTime())) return String(val);
            return d.toLocaleString('es-ES', {
                year: 'numeric', month: '2-digit', day: '2-digit',
                hour: '2-digit', minute: '2-digit', second: '2-digit',
                hour12: false
            });
        } catch {
            return String(val);
        }
    }

    function escapeHtml(str) {
        if (str === null || str === undefined) return '';
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }

    function showToast(type, message) {
        const container = document.getElementById('toast-container');
        if (!container) return;

        const toast = document.createElement('div');
        toast.className = `toast toast-${type}`;
        toast.innerHTML = `
            <div class="toast-content">${escapeHtml(message)}</div>
            <button class="toast-close" onclick="this.parentElement.remove()">&times;</button>
        `;

        container.appendChild(toast);
        setTimeout(() => {
            toast.classList.add('fade-out');
            setTimeout(() => toast.remove(), 300);
        }, 4000);
    }

    return {
        init,
        setActiveDevice
    };
})();

document.addEventListener('DOMContentLoaded', () => {
    App.init();
});
