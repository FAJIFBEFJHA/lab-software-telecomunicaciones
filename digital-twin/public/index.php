<?php
declare(strict_types=1);

namespace DigitalTwin;

require dirname(__DIR__) . '/src/Backend.php';
require dirname(__DIR__) . '/src/Runtime.php';

ini_set('display_errors', '0');
header("Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
header('Cache-Control: no-store');
header('X-Content-Type-Options: nosniff');
header('Referrer-Policy: no-referrer');

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);
$api = is_string($path) && str_starts_with($path, '/api/');
$pageError = null;
$role = null;
$csrf = '';

try {
    $config = config();
    startSession();
    $username = $_SESSION['username'] ?? '';
    $role = $config['users'][$username]['role'] ?? null;
    $operator = $role === 'operator';
    if ($path === '/login') {
        requiredMethod('POST', $method);
        if (login($config)) {
            header('Location: /', true, 303);
            exit;
        }
        throw new HttpError(401, 'login_failed', 'Usuario o contraseña incorrectos.');
    }
    if ($path === '/logout') {
        requiredMethod('POST', $method);
        logout();
        header('Location: /', true, 303);
        exit;
    }
    if ($api) {
        if ($role === null) {
            throw new HttpError(401, 'session_required', 'Inicia sesión para consultar el panel.');
        }
        $backend = new Backend($config);
        if ($path === '/api/nodes') {
            requiredMethod('GET', $method);
            session_write_close();
            $data = $backend->nodes($operator);
        } elseif (preg_match('~\A/api/nodes/([A-Za-z0-9_-]{1,64})/config\z~', $path, $parts)) {
            requiredMethod('PUT', $method);
            if (!$operator || !in_array($parts[1], $config['control_nodes'], true)) {
                throw new HttpError(403, 'control_denied', 'Tu sesión no puede controlar este nodo.');
            }
            requireCsrf($_SERVER['HTTP_X_CSRF_TOKEN'] ?? null);
            $interval = requestedInterval();
            session_write_close();
            $data = $backend->setInterval($parts[1], $interval);
        } else {
            throw new HttpError(404, 'route_missing', 'Ruta no disponible.');
        }
        jsonResponse(['ok' => true, 'data' => $data]);
    }
    if ($path !== '/') {
        throw new HttpError(404, 'route_missing', 'Ruta no disponible.');
    }
    requiredMethod('GET', $method);
} catch (\Throwable $error) {
    $safe = $error instanceof HttpError ? $error : new HttpError(500, 'internal_error', 'Error interno de la fachada.');
    http_response_code($safe->status);
    if ($api) {
        jsonResponse(['ok' => false, 'error' => ['code' => $safe->codeName, 'message' => $safe->getMessage()]]);
    }
    $pageError = $safe->getMessage();
}
if (session_status() === PHP_SESSION_ACTIVE) {
    $csrf = csrf();
    session_write_close();
}
header('Content-Type: text/html; charset=utf-8');
require dirname(__DIR__) . '/src/page.php';

function jsonResponse(array $body): never
{
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode($body, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
    exit;
}
