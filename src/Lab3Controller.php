<?php
declare(strict_types=1);

namespace Lab2;

final class Lab3Controller
{
    public static function dispatch(string $path, string $method): ?array
    {
        $nodeId = null;
        if ($path === '/api/v1/devices' && $method === 'POST') {
            $route = 'register';
            $allowed = 'POST';
        } elseif ($path === '/api/v1/telemetry/batch') {
            $route = 'batch';
            $allowed = 'POST';
        } elseif ($path === '/api/v1/device/config') {
            $route = 'device_config';
            $allowed = 'GET';
        } elseif ($path === '/api/v1/twin/nodes') {
            $route = 'twin_read';
            $allowed = 'GET';
        } elseif (preg_match('~\A/api/v1/twin/nodes/([^/]+)/config\z~', $path, $match)) {
            $nodeId = $match[1];
            $route = 'twin_control';
            $allowed = 'PUT';
        } else {
            return null;
        }
        if ($method !== $allowed) {
            header('Allow: ' . $allowed);
            throw new ApiException(405, 'method_not_allowed', 'Metodo no permitido.');
        }
        $pdo = Database::connect();
        $principal = RestAuth::authenticate($pdo, withTwin: true);
        if ($route === 'register') {
            RestAuth::requireAdmin($principal);
        } else {
            self::requireRole($principal, in_array($route, ['batch', 'device_config'], true) ? 'device' : $route);
        }
        ApiInput::query([]);
        if ($route === 'register') {
            return (new DeviceRepository($pdo))->register(...self::registration());
        }
        if ($route === 'batch' || $route === 'device_config') {
            return [200, $route === 'batch' ? TelemetryBatch::receive($pdo, $principal)
                : (new TwinRepository($pdo))->configuration($principal['id'])];
        }
        $twin = new TwinRepository($pdo);
        if ($route === 'twin_read') {
            return [200, $twin->nodes()];
        }
        if (!ApiInput::isNodeId($nodeId)) {
            ApiInput::invalid('node_id', 'Identificador invalido.');
        }
        if (!in_array($nodeId, $principal['nodes'], true)) {
            throw new ApiException(403, 'forbidden', 'Nodo fuera del permiso de control.');
        }
        $payload = ApiInput::jsonBody(16384);
        $interval = $payload->interval_ms ?? null;
        if (count(get_object_vars($payload)) !== 1 || !TwinRepository::validInterval($interval)) {
            ApiInput::invalid('interval_ms', 'Se requiere un entero entre 1000 y 60000.');
        }
        [$configuration, $acceptedAt] = $twin->putConfiguration($nodeId, $interval);
        return [200, $configuration, ['accepted_at' => $acceptedAt]];
    }

    private static function requireRole(array $principal, string $role): void
    {
        if ($principal['role'] !== $role) {
            throw new ApiException(403, 'forbidden', 'La credencial no permite esta operacion.');
        }
    }

    private static function registration(): array
    {
        $data = get_object_vars(ApiInput::jsonBody(16384));
        if (array_diff(array_keys($data), ['node_id', 'name', 'kind'])) {
            ApiInput::invalid('body', 'Solo se admiten node_id, name y kind.');
        }
        if (!ApiInput::isNodeId($data['node_id'] ?? null)) {
            ApiInput::invalid('node_id', 'Identificador invalido.');
        }
        $name = $data['name'] ?? null;
        if (!is_string($name) || trim($name) === '' || !preg_match('/\A[^\p{Cc}]{1,100}\z/u', $name)) {
            ApiInput::invalid('name', 'Se requiere un nombre de 1 a 100 caracteres.');
        }
        $kind = $data['kind'] ?? null;
        if (!in_array($kind, ['physical', 'virtual'], true)) {
            ApiInput::invalid('kind', 'Use physical o virtual.');
        }
        return [$data['node_id'], $name, $kind];
    }
}
