<?php
declare(strict_types=1);

namespace Lab2;

use PDO;

final class RestAuth
{
    public static function bearerToken(): string
    {
        if (!preg_match('/\ABearer ([a-f0-9]{64})\z/i', $_SERVER['HTTP_AUTHORIZATION'] ?? '', $match)) {
            throw new ApiException(401, 'unauthorized', 'Token ausente o invalido.');
        }
        return $match[1];
    }

    public static function authenticate(PDO $pdo, bool $withTwin = false): array
    {
        $token = self::bearerToken();
        $digest = 'sha256:' . hash('sha256', $token);
        $path = PrivateConfig::path('admin.local.json');
        if (is_file($path)) {
            $admin = json_decode(file_get_contents($path), true, 8, JSON_THROW_ON_ERROR);
            if (!is_array($admin) || !isset($admin['token_hash']) || !is_string($admin['token_hash'])) {
                throw new \RuntimeException('Invalid private admin configuration.');
            }
            if (hash_equals($admin['token_hash'], $digest)) {
                return ['role' => 'admin'];
            }
        }
        $device = (new DeviceRepository($pdo))->authenticate($token);
        if ($device !== null) {
            return ['role' => 'device'] + $device;
        }
        if ($withTwin && ($twin = self::twinPrincipal($digest)) !== null) {
            return $twin;
        }
        throw new ApiException(401, 'unauthorized', 'Token ausente o invalido.');
    }

    public static function requireAdmin(array $principal): void
    {
        if ($principal['role'] !== 'admin') {
            throw new ApiException(403, 'forbidden', 'Se requiere autenticacion administrativa.');
        }
    }

    public static function requireDeviceAccess(array $principal, int $id): void
    {
        if ($principal['role'] !== 'admin' && $principal['id'] !== $id) {
            throw new ApiException(403, 'forbidden', 'No tiene acceso a este dispositivo.');
        }
    }

    private static function twinPrincipal(string $digest): ?array
    {
        $path = PrivateConfig::path('twin.local.json');
        if (!is_file($path)) {
            return null;
        }
        $config = json_decode(file_get_contents($path), true, 8, JSON_THROW_ON_ERROR);
        foreach (['read_token_hash', 'control_token_hash'] as $key) {
            if (!is_string($config[$key] ?? null) || !preg_match('/\Asha256:[a-f0-9]{64}\z/', $config[$key])) {
                throw new \RuntimeException('Configuracion privada Twin invalida.');
            }
        }
        $nodes = $config['control_nodes'] ?? null;
        if ($config['read_token_hash'] === $config['control_token_hash'] || !is_array($nodes) || !array_is_list($nodes)) {
            throw new \RuntimeException('Configuracion privada Twin invalida.');
        }
        foreach ($nodes as $node) {
            if (!ApiInput::isNodeId($node)) {
                throw new \RuntimeException('Identidad de control Twin invalida.');
            }
        }
        if (hash_equals($config['read_token_hash'], $digest)) {
            return ['role' => 'twin_read'];
        }
        if (hash_equals($config['control_token_hash'], $digest)) {
            return ['role' => 'twin_control', 'nodes' => $nodes];
        }
        return null;
    }
}
