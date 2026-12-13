<?php
declare(strict_types=1);

namespace DigitalTwin;

function config(): array
{
    $path = realpath(getenv('LAB3_TWIN_CONFIG') ?: '');
    $public = realpath(dirname(__DIR__) . '/public');
    if ($path === false || !is_file($path) || $public === false
        || str_starts_with(strtolower($path), strtolower($public . DIRECTORY_SEPARATOR))) {
        throw new HttpError(503, 'configuration_required', 'Se requiere configurar la fachada en el servidor.');
    }
    $config = require $path;
    if (!is_array($config)) {
        invalidConfig();
    }
    $origin = $config['backend_origin'] ?? null;
    $parts = is_string($origin) ? parse_url($origin) : false;
    if (!is_array($parts) || empty($parts['host']) || !in_array($parts['scheme'] ?? '', ['http', 'https'], true)
        || strpbrk($origin, "\\ \t\r\n") !== false || !in_array($parts['path'] ?? '', ['', '/'], true)
        || array_intersect(['user', 'pass', 'query', 'fragment'], array_keys($parts))
        || ($parts['scheme'] === 'http' && !in_array($parts['host'], ['127.0.0.1', '[::1]'], true))) {
        invalidConfig();
    }
    $config['backend_origin'] = rtrim($origin, '/');
    foreach (['read_bearer', 'control_bearer'] as $name) {
        if (!is_string($config[$name] ?? null) || !preg_match('/\A[a-f0-9]{64}\z/', $config[$name])) {
            invalidConfig();
        }
    }
    if (hash_equals($config['read_bearer'], $config['control_bearer'])) {
        invalidConfig();
    }
    foreach (['poll_ms' => [200, 60000], 'stale_ms' => [1000, 86400000], 'backend_timeout_ms' => [200, 15000]] as $name => [$min, $max]) {
        if (!is_int($config[$name] ?? null) || $config[$name] < $min || $config[$name] > $max) {
            invalidConfig();
        }
    }
    if (!is_array($config['control_nodes'] ?? null) || !array_is_list($config['control_nodes'])) {
        invalidConfig();
    }
    foreach ($config['control_nodes'] as $id) {
        if (!Backend::isNodeId($id)) {
            invalidConfig();
        }
    }
    if (!is_array($config['users'] ?? null) || $config['users'] === []) {
        invalidConfig();
    }
    foreach ($config['users'] as $name => $user) {
        if (!is_string($name) || !preg_match('/\A[A-Za-z0-9_-]{1,40}\z/', $name) || !is_array($user)
            || !in_array($user['role'] ?? null, ['viewer', 'operator'], true)
            || !is_string($user['password_hash'] ?? null) || password_get_info($user['password_hash'])['algo'] === null) {
            invalidConfig();
        }
    }
    return $config;
}

function invalidConfig(): never
{
    throw new HttpError(503, 'invalid_configuration', 'La configuración privada de la fachada es inválida.');
}

function startSession(): void
{
    $https = in_array(strtolower($_SERVER['HTTPS'] ?? ''), ['on', '1'], true);
    $loopback = in_array($_SERVER['REMOTE_ADDR'] ?? '', ['127.0.0.1', '::1'], true)
        && preg_match('/\A(?:127\.0\.0\.1|\[::1\]|localhost)(?::[0-9]{1,5})?\z/i', $_SERVER['HTTP_HOST'] ?? '');
    if (!$https && !$loopback) {
        throw new HttpError(403, 'https_required', 'Usa HTTPS fuera de loopback.');
    }
    session_name('LAB3_TWIN');
    if (!session_start([
        'use_strict_mode' => 1, 'use_only_cookies' => 1, 'cookie_httponly' => 1,
        'cookie_secure' => $https, 'cookie_samesite' => 'Strict', 'cookie_path' => '/',
    ])) {
        throw new HttpError(503, 'session_unavailable', 'No se pudo iniciar la sesión.');
    }
}

function csrf(): string
{
    return $_SESSION['csrf'] ??= bin2hex(random_bytes(32));
}

function requireCsrf(mixed $token): void
{
    if (!is_string($token) || !hash_equals(csrf(), $token)) {
        throw new HttpError(403, 'csrf_invalid', 'La protección de sesión rechazó la operación. Recarga el panel.');
    }
}

function login(array $config): bool
{
    requireCsrf($_POST['csrf'] ?? null);
    $name = $_POST['username'] ?? null;
    $password = $_POST['password'] ?? null;
    $user = is_string($name) ? ($config['users'][$name] ?? null) : null;
    if (!is_array($user) || !is_string($password) || strlen($password) > 72
        || !password_verify($password, $user['password_hash'])) {
        return false;
    }
    if (!session_regenerate_id(true)) {
        throw new HttpError(503, 'session_unavailable', 'No se pudo iniciar la sesión.');
    }
    $_SESSION = ['username' => $name];
    return true;
}

function logout(): void
{
    requireCsrf($_POST['csrf'] ?? null);
    $_SESSION = [];
    $cookie = session_get_cookie_params();
    setcookie(session_name(), '', [
        'expires' => 1, 'path' => $cookie['path'], 'secure' => $cookie['secure'],
        'httponly' => $cookie['httponly'], 'samesite' => $cookie['samesite'],
    ]);
    session_destroy();
}

function requiredMethod(string $expected, string $method): void
{
    if ($expected !== $method) {
        header('Allow: ' . $expected);
        throw new HttpError(405, 'method_not_allowed', 'Método no permitido.');
    }
}

function requestedInterval(): int
{
    $contentType = strtolower(trim(explode(';', $_SERVER['CONTENT_TYPE'] ?? '', 2)[0]));
    if ($contentType !== 'application/json') {
        throw new HttpError(415, 'content_type', 'Envía un objeto JSON.');
    }
    $raw = file_get_contents('php://input', false, null, 0, 1025);
    if ($raw === false || strlen($raw) > 1024) {
        throw new HttpError(422, 'invalid_interval', 'Cuerpo de control demasiado grande.');
    }
    try {
        $body = json_decode($raw, false, 8, JSON_THROW_ON_ERROR);
    } catch (\JsonException) {
        throw new HttpError(400, 'malformed_json', 'JSON de control inválido.');
    }
    if (!$body instanceof \stdClass || count(get_object_vars($body)) !== 1 || !Backend::isInterval($body->interval_ms ?? null)) {
        throw new HttpError(422, 'invalid_interval', 'Indica un intervalo entero entre 1000 y 60000 ms.');
    }
    return $body->interval_ms;
}
