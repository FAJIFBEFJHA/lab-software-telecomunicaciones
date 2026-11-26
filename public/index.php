<?php
declare(strict_types=1);

ini_set('display_errors', '0');

$path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);

if ($_SERVER['REQUEST_METHOD'] === 'GET' && ($path === '/' || $path === '/index.html')) {
    header('Content-Type: text/html; charset=utf-8');
    header('Cache-Control: no-cache, no-store, must-revalidate');
    readfile(__DIR__ . '/dashboard/index.html');
    return;
}

if (PHP_SAPI === 'cli-server' && is_file(__DIR__ . $path)) {
    return false;
}

require dirname(__DIR__) . '/src/bootstrap.php';
\Lab2\ApiController::handle();
