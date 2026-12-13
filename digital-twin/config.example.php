<?php
declare(strict_types=1);

return [
    'backend_origin' => 'http://127.0.0.1:18083',
    'read_bearer' => '',
    'control_bearer' => '',
    'control_nodes' => ['virtual-01'],
    'poll_ms' => 2000,
    'stale_ms' => 15000,
    'backend_timeout_ms' => 3000,
    'users' => [
        'consulta' => ['role' => 'viewer', 'password_hash' => ''],
        'operador' => ['role' => 'operator', 'password_hash' => ''],
    ],
];
