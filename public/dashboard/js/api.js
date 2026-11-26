/**
 * api.js - Cliente API REST para Laboratorio 2
 * Gestiona autenticación por Bearer Token y peticiones al backend /api/v1
 */

const Api = (() => {
    const TOKEN_KEY = 'lab2_admin_token';
    const BASE_URL = '/api/v1';

    function getToken() {
        return sessionStorage.getItem(TOKEN_KEY) || '';
    }

    function setToken(token) {
        if (!token || typeof token !== 'string') {
            sessionStorage.removeItem(TOKEN_KEY);
            return;
        }
        sessionStorage.setItem(TOKEN_KEY, token.trim());
    }

    function clearToken() {
        sessionStorage.removeItem(TOKEN_KEY);
    }

    function hasToken() {
        const token = getToken();
        return token.length === 64 && /^[0-9a-fA-F]{64}$/.test(token);
    }

    class ApiError extends Error {
        constructor(message, errorPayload, status) {
            super(message || 'Error en petición a la API');
            this.name = 'ApiError';
            this.status = status;
            this.code = errorPayload?.code || 'unknown_error';
            this.details = errorPayload?.details || {};
        }
    }

    async function request(endpoint, options = {}) {
        const token = getToken();
        if (!token) {
            window.dispatchEvent(new CustomEvent('auth:required', { detail: { reason: 'missing_token' } }));
            throw new ApiError('Token de administrador no configurado.', { code: 'missing_token' }, 401);
        }

        const headers = {
            'Accept': 'application/json',
            'Authorization': `Bearer ${token}`,
            ...(options.headers || {})
        };

        if (options.body && typeof options.body === 'object' && !(options.body instanceof FormData)) {
            headers['Content-Type'] = 'application/json';
            options.body = JSON.stringify(options.body);
        }

        let response;
        try {
            response = await fetch(`${BASE_URL}${endpoint}`, {
                ...options,
                headers
            });
        } catch (netErr) {
            throw new ApiError(`Error de red o conexión no disponible: ${netErr.message}`, { code: 'network_error' }, 0);
        }

        let payload = null;
        const contentType = response.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
            try {
                payload = await response.json();
            } catch {
                payload = null;
            }
        }

        if (response.status === 401) {
            window.dispatchEvent(new CustomEvent('auth:unauthorized', {
                detail: { status: 401, error: payload?.error }
            }));
            throw new ApiError(payload?.error?.message || 'Token no autorizado o expirado.', payload?.error, 401);
        }

        if (!response.ok || (payload && payload.ok === false)) {
            const errInfo = payload?.error || { code: 'http_error', message: `HTTP ${response.status}: ${response.statusText}` };
            throw new ApiError(errInfo.message || 'Error en la petición.', errInfo, response.status);
        }

        return payload;
    }

    return {
        getToken,
        setToken,
        clearToken,
        hasToken,
        ApiError,

        async getDevices(params = {}) {
            const query = new URLSearchParams();
            if (params.limit !== undefined) query.set('limit', params.limit);
            if (params.offset !== undefined) query.set('offset', params.offset);
            const qs = query.toString() ? `?${query.toString()}` : '';
            return await request(`/devices${qs}`, { method: 'GET' });
        },

        async getDeviceTelemetry(deviceId, params = {}) {
            const query = new URLSearchParams();
            if (params.limit !== undefined) query.set('limit', params.limit);
            if (params.offset !== undefined) query.set('offset', params.offset);
            if (params.time_field) query.set('time_field', params.time_field);
            if (params.from !== undefined && params.from !== null && params.from !== '') query.set('from', params.from);
            if (params.to !== undefined && params.to !== null && params.to !== '') query.set('to', params.to);
            const qs = query.toString() ? `?${query.toString()}` : '';
            return await request(`/devices/${encodeURIComponent(deviceId)}/telemetry${qs}`, { method: 'GET' });
        },

        async putDeviceConfig(deviceId, key, value) {
            return await request(`/devices/${encodeURIComponent(deviceId)}/config`, {
                method: 'PUT',
                body: { key, value }
            });
        },

        async getEvents(params = {}) {
            const query = new URLSearchParams();
            if (params.limit !== undefined) query.set('limit', params.limit);
            if (params.offset !== undefined) query.set('offset', params.offset);
            if (params.device_id) query.set('device_id', params.device_id);
            if (params.type) query.set('type', params.type);
            if (params.severity) query.set('severity', params.severity);
            if (params.from !== undefined && params.from !== null && params.from !== '') query.set('from', params.from);
            if (params.to !== undefined && params.to !== null && params.to !== '') query.set('to', params.to);
            const qs = query.toString() ? `?${query.toString()}` : '';
            return await request(`/events${qs}`, { method: 'GET' });
        }
    };
})();
