<?php
declare(strict_types=1);

function requestHandle(string $base, string $method, string $path, string $token = '', array|string|null $input = null): CurlHandle
{
    $handle = curl_init($base . $path);
    $headers = ['Content-Type: application/json'];
    if ($token !== '') {
        $headers[] = "Authorization: Bearer $token";
    }
    curl_setopt_array($handle, [
        CURLOPT_CUSTOMREQUEST => $method, CURLOPT_RETURNTRANSFER => true, CURLOPT_HTTPHEADER => $headers,
        CURLOPT_TIMEOUT => 8, CURLOPT_CONNECTTIMEOUT => 1, CURLOPT_PROXY => '',
    ]);
    if ($input !== null) {
        curl_setopt($handle, CURLOPT_POSTFIELDS, is_array($input) ? json_encode($input, JSON_THROW_ON_ERROR) : $input);
    }
    return $handle;
}

function httpStatus(string $base, string $method, string $path, string $token = ''): int
{
    $handle = requestHandle($base, $method, $path, $token);
    curl_exec($handle);
    return curl_getinfo($handle, CURLINFO_RESPONSE_CODE);
}

function http(string $base, string $method, string $path, string $token, int $expected, array|string|null $input = null): array
{
    $handle = requestHandle($base, $method, $path, $token, $input);
    $response = curl_exec($handle);
    $status = curl_getinfo($handle, CURLINFO_RESPONSE_CODE);
    if ($status !== $expected || !is_string($response)) {
        $line = debug_backtrace(DEBUG_BACKTRACE_IGNORE_ARGS, 1)[0]['line'];
        throw new RuntimeException("$method $path, llamada en linea $line: esperado $expected, recibido $status.");
    }
    return responseBody($response, $status);
}

function responseBody(string $response, int $status): array
{
    $body = json_decode($response, true, 32, JSON_THROW_ON_ERROR);
    $success = $status < 400;
    check(($body['ok'] ?? null) === $success && ($body['meta']['api_version'] ?? null) === 'v1'
        && isset($body[$success ? 'data' : 'error']), 'Envoltura de respuesta v1 invalida.');
    return $body;
}

function sample(string $node, int $seq, array $extensions = [], int $value = 1): array
{
    return ['node_id' => $node, 'seq' => $seq, 'timestamp' => null, 'value' => $value, 'rssi' => null,
        'extensions' => (object) $extensions];
}

function registerNode(string $base, string $admin, string $node, string $kind = 'virtual'): string
{
    $body = http($base, 'POST', '/api/v1/devices', $admin, 201, ['node_id' => $node, 'name' => $node, 'kind' => $kind]);
    $token = $body['data']['token'] ?? null;
    check(($body['data']['node_id'] ?? null) === $node && is_string($token) && preg_match('/\A[a-f0-9]{64}\z/', $token) === 1,
        'Identidad o formato de token incorrectos en el alta.');
    return $token;
}

function sqlSamples(PDO $pdo, string $node): array
{
    $query = $pdo->prepare('SELECT t.seq, t.value, t.received_at, t.extensions FROM telemetry t
        JOIN devices d ON d.id = t.device_id WHERE d.node_id = ? ORDER BY t.seq');
    $query->execute([$node]);
    return $query->fetchAll();
}

function checkBatch(array $body, string $node, array $expected): void
{
    $results = [];
    foreach ($expected as $index => [$seq, $status]) {
        $results[] = ['index' => $index, 'seq' => $seq, 'status' => $status];
    }
    check($body['data'] === ['node_id' => $node, 'results' => $results], 'Acuse parcial incorrecto.');
}

function twinNode(string $base, string $reader, string $node, array $secrets = []): array
{
    $data = http($base, 'GET', '/api/v1/twin/nodes', $reader, 200)['data'];
    $found = null;
    $serialized = json_encode($data, JSON_THROW_ON_ERROR);
    foreach ($secrets as $secret) {
        check(!str_contains($serialized, $secret) && !str_contains($serialized, hash('sha256', $secret)),
            'Twin expuso una credencial.');
    }
    foreach ($data as $item) {
        check(array_keys($item) === ['node_id', 'kind', 'value', 'seq', 'pir_simulated', 'received_at', 'desired', 'reported'],
            'Campos de consulta Twin inesperados.');
        if ($item['node_id'] === $node) {
            $found = $item;
        }
    }
    check($found !== null, 'Nodo ausente de la consulta Twin.');
    return $found;
}

function concurrentControl(PDO $pdo, array $origins, string $path, string $control, array $intervals): array
{
    $multi = curl_multi_init();
    $handles = [];
    $pdo->beginTransaction();
    try {
        $lock = $pdo->query("SELECT id FROM devices WHERE node_id = 'virtual-backend' FOR UPDATE");
        check($lock->fetchColumn() !== false, 'Falta nodo para verificar concurrencia.');
        $lock->closeCursor();
        foreach ($origins as $i => $origin) {
            $handles[] = $handle = requestHandle($origin, 'PUT', $path, $control, ['interval_ms' => $intervals[$i]]);
            curl_multi_add_handle($multi, $handle);
        }
        waitFor(static function () use ($multi, $handles): bool {
            curl_multi_exec($multi, $running);
            return $running === count($handles) && array_reduce($handles,
                fn ($sent, $handle) => $sent && curl_getinfo($handle, CURLINFO_SIZE_UPLOAD) > 0, true);
        }, 'No se pudieron enviar ambas solicitudes antes de soltar el bloqueo.', 4);
        $pdo->commit();
        do {
            curl_multi_exec($multi, $running);
            if ($running) {
                curl_multi_select($multi, 0.1);
            }
        } while ($running);
        return array_map(static function (CurlHandle $handle): array {
            check(curl_getinfo($handle, CURLINFO_RESPONSE_CODE) === 200, 'PUT concurrente sin resultado 200.');
            return responseBody(curl_multi_getcontent($handle), 200)['data'];
        }, $handles);
    } finally {
        if ($pdo->inTransaction()) {
            $pdo->rollBack();
        }
        foreach ($handles as $handle) {
            curl_multi_remove_handle($multi, $handle);
        }
        curl_multi_close($multi);
    }
}

function backendTests(PDO $pdo, PDO $root, string $base, string $peer, array $secrets): void
{
    $devices = '/api/v1/devices';
    $single = '/api/v1/telemetry';
    $batch = "$single/batch";
    $config = '/api/v1/device/config';
    $twin = '/api/v1/twin/nodes';
    $node = 'virtual-backend';
    $put = "$twin/$node/config";
    $fixture = ['node_id' => $node, 'name' => $node, 'kind' => 'virtual'];
    ['admin' => $admin, 'read' => $read, 'control' => $control, 'esp32-01' => $historical, 'esp32-02' => $other] = $secrets;

    http($base, 'POST', $devices, '', 401, $fixture);
    http($base, 'POST', $devices, $historical, 403, $fixture);
    http($base, 'POST', $devices, $read, 403, $fixture);
    http($base, 'POST', $devices, $admin, 422, array_replace($fixture, ['kind' => 'unknown']));
    $token = registerNode($base, $admin, $node);
    $repeat = http($base, 'POST', $devices, $admin, 200, $fixture);
    check($repeat['data'] === $fixture, 'El alta repetida no debe cambiar la ficha ni devolver token.');
    http($base, 'POST', $devices, $admin, 409, array_replace($fixture, ['kind' => 'physical']));
    http($base, 'POST', $devices, $admin, 409, array_replace($fixture, ['name' => 'Otro nombre']));
    $legacy = ['node_id' => 'esp32-01', 'name' => 'esp32-01', 'kind' => 'physical'];
    check(http($base, 'POST', $devices, $admin, 200, $legacy)['data'] === $legacy, 'Se modifico una identidad previa.');
    $stored = $pdo->query("SELECT token_hash FROM devices WHERE node_id = 'virtual-backend'")->fetchColumn();
    check($stored === 'sha256:' . hash('sha256', $token), 'El hash almacenado no coincide.');
    echo "PASS registro 201/200/409, proteccion 401/403 y token privado persistido como hash.\n";

    $noSample = twinNode($base, $read, $node, [...array_values($secrets), $token]);
    check($noSample === [
        'node_id' => $node, 'kind' => 'virtual', 'value' => null, 'seq' => null, 'pir_simulated' => null,
        'received_at' => null, 'desired' => ['version' => 0, 'interval_ms' => 5000], 'reported' => null,
    ] && twinNode($base, $read, 'esp32-02')['kind'] === 'physical', 'Twin sin muestra o tipo incorrecto.');
    foreach (['' => 401, $control => 403, $admin => 403, $token => 403] as $credential => $status) {
        http($base, 'GET', $twin, $credential, $status);
    }

    $old = ['pir_simulated' => true, 'pir_source' => 'virtual', 'config_version' => 0, 'interval_ms' => 5000];
    $payload = sample($node, 10, $old);
    $fresh = http($base, 'POST', $single, $token, 201, $payload)['data'];
    $again = http($base, 'POST', $single, $token, 200, $payload)['data'];
    check($fresh === $again && $fresh['seq'] === 10 && $fresh['node_id'] === $node && count(sqlSamples($pdo, $node)) === 1,
        'La clave SQL o el acuse individual no se conservaron.');
    http($base, 'POST', $single, $token, 409, sample($node, 10, $old, 0));
    http($base, 'POST', $single, $other, 403, $payload);

    $batchInput = ['messages' => [sample($node, 11), sample($node, 12, $old), sample($node, 13, $old)]];
    checkBatch(http($base, 'POST', $batch, $token, 200, $batchInput), $node, [[11, 201], [12, 201], [13, 201]]);
    checkBatch(http($base, 'POST', $batch, $token, 200, $batchInput), $node, [[11, 200], [12, 200], [13, 200]]);
    $invalid = array_replace(sample($node, 14), ['value' => true]);
    $badSeq = array_replace(sample($node, 15), ['seq' => '15']);
    checkBatch(http($base, 'POST', $batch, $token, 200, ['messages' => [
        $invalid, $badSeq, sample($node, 13, $old, 0), sample($node, 16, $old),
    ]]), $node, [[14, 422], [null, 422], [13, 409], [16, 201]]);

    $first = sample($node, 20);
    http($base, 'POST', $batch, '', 401, $batchInput);
    http($base, 'POST', $batch, $admin, 403, $batchInput);
    http($base, 'POST', $batch, $other, 403, $batchInput);
    http($base, 'POST', $batch, $token, 403, ['messages' => [$first, sample('esp32-02', 21)]]);
    http($base, 'POST', $batch, $token, 422, ['messages' => [$first, ['seq' => 21]]]);
    http($base, 'POST', $batch, $token, 422, ['messages' => [$first, null]]);
    http($base, 'POST', $batch, $token, 400, '{"messages":[}');
    http($base, 'POST', $batch, $token, 422, ['messages' => []]);
    http($base, 'POST', $batch, $token, 422, ['messages' => array_fill(0, 11, $first)]);
    http($base, 'POST', $batch, $token, 422, '{"messages":[],"messages":[' . json_encode($first) . ']}');
    http($base, 'POST', $batch, $token, 422, str_repeat(' ', 256 * 1024) . json_encode($batchInput));
    $firstJson = json_encode($first, JSON_THROW_ON_ERROR);
    $large = '{"messages":[' . $firstJson . ',{' . str_repeat(' ', 16384) . substr($firstJson, 1) . ']}';
    http($base, 'POST', $batch, $token, 422, $large);
    check(array_column(sqlSamples($pdo, $node), 'seq') === [10, 11, 12, 13, 16] && sqlSamples($pdo, 'esp32-02') === [],
        'Se detectaron escrituras de entradas rechazadas.');
    $exact = '{' . str_repeat(' ', 16384 - strlen($firstJson)) . substr($firstJson, 1);
    checkBatch(http($base, 'POST', $batch, $token, 200, '{"messages":[' . $exact . ']}'), $node, [[20, 201]]);
    echo "PASS individual y lotes completos, parciales y repetidos. Limites e identidades mixtas sin escrituras.\n";

    $root->exec("CREATE TRIGGER lab3_test_reject BEFORE INSERT ON telemetry FOR EACH ROW
        BEGIN IF NEW.seq = 42 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'lab3 fixture'; END IF; END");
    try {
        checkBatch(http($base, 'POST', $batch, $token, 200, ['messages' => [
            sample($node, 41, $old), sample($node, 42, $old), sample($node, 43, $old),
        ]]), $node, [[41, 201], [42, 500], [43, 201]]);
        check(array_column(sqlSamples($pdo, $node), 'seq') === [10, 11, 12, 13, 16, 20, 41, 43],
            'El fallo SQL altero las muestras persistidas.');
    } finally {
        $root->exec('DROP TRIGGER lab3_test_reject');
    }
    echo "PASS fallo de escritura MariaDB. Acuse 500 para una entrada y commit de las otras dos.\n";

    $initial = ['node_id' => $node, 'version' => 0, 'interval_ms' => 5000];
    check(http($base, 'GET', $config, $token, 200)['data'] === $initial
        && http($base, 'GET', $config, $other, 200)['data']['node_id'] === 'esp32-02', 'GET config no usa al titular.');
    http($base, 'GET', $config, '', 401);
    http($base, 'GET', $config, $admin, 403);
    foreach (['' => 401, $token => 403, $admin => 403, $read => 403] as $credential => $status) {
        http($base, 'PUT', $put, $credential, $status, ['interval_ms' => 2000]);
    }
    http($base, 'PUT', "$twin/esp32-02/config", $control, 403, ['interval_ms' => 2000]);
    http($base, 'PUT', "$twin/missing-node/config", $control, 404, ['interval_ms' => 2000]);
    foreach ([999, 60001, true, '2000'] as $interval) {
        http($base, 'PUT', $put, $control, 422, ['interval_ms' => $interval]);
    }
    http($base, 'PUT', $put, $control, 422, '{"interval_ms":1000.0}');
    $firstVersion = http($base, 'PUT', $put, $control, 200, ['interval_ms' => 1000])['data'];
    check($firstVersion === ['node_id' => $node, 'version' => 1, 'interval_ms' => 1000]
        && http($base, 'PUT', $put, $control, 200, ['interval_ms' => 1000])['data'] === $firstVersion,
        'Cambio inicial o repeticion de intervalo incorrectos.');
    $upper = http($base, 'PUT', $put, $control, 200, ['interval_ms' => 60000])['data'];
    check($upper['version'] === 2 && $upper['interval_ms'] === 60000, 'Limite superior invalido.');
    [$firstConcurrent, $secondConcurrent] = concurrentControl($pdo, [$base, $peer], $put, $control, [2100, 2200]);
    $versions = [$firstConcurrent['version'], $secondConcurrent['version']];
    sort($versions);
    check($versions === [3, 4] && $firstConcurrent['interval_ms'] === 2100 && $secondConcurrent['interval_ms'] === 2200,
        'Cambios concurrentes no obtuvieron versiones consecutivas.');
    $equal = concurrentControl($pdo, [$base, $peer], $put, $control, [2300, 2300]);
    $wanted = ['node_id' => $node, 'version' => 5, 'interval_ms' => 2300];
    check($equal === [$wanted, $wanted] && http($base, 'GET', $config, $token, 200)['data'] === $wanted,
        'Repeticion concurrente incremento la version o no persistio.');
    echo "PASS control separado, limites inclusivos y PUT concurrentes. Versiones 3/4 y 5/5.\n";

    $before = twinNode($base, $read, $node);
    check($before['seq'] === 43 && $before['reported'] === ['version' => 0, 'interval_ms' => 5000]
        && $before['desired'] === ['version' => 5, 'interval_ms' => 2300], 'El PUT altero el estado reportado.');
    $new = ['pir_simulated' => true, 'pir_source' => 'virtual', 'config_version' => 5, 'interval_ms' => 2300];
    http($base, 'POST', $single, $token, 201, sample($node, 50, $new, 0));
    $current = twinNode($base, $read, $node, [...array_values($secrets), $token]);
    $row = sqlSamples($pdo, $node);
    check($current['seq'] === 50 && $current['value'] === 0 && $current['pir_simulated'] === true
        && $current['reported'] === $current['desired'] && str_ends_with($current['received_at'], 'Z')
        && $current['received_at'] === Lab2\ManagementRepository::utc(end($row)['received_at']),
        'Twin no refleja la ultima secuencia o su fecha de recepcion UTC.');
    http($base, 'POST', $single, $token, 201, sample($node, 49, $old));
    check(twinNode($base, $read, $node) === $current, 'La llegada atrasada hizo retroceder Twin.');
    http($base, 'POST', $single, $token, 201, sample($node, 51));
    $unreported = twinNode($base, $read, $node);
    check($unreported['seq'] === 51 && $unreported['reported'] === null && $unreported['pir_simulated'] === null,
        'El reporte debe depender solo de las extensions de la muestra mas reciente.');
    echo "PASS Twin sin muestras, reporte previo y aplicado, llegada atrasada, UTC y privacidad.\n";

    $sequences = range(60, 69);
    $full = json_encode(['messages' => array_map(
        fn ($seq) => sample($node, $seq, ['text' => '],{}"\\']), $sequences)], JSON_THROW_ON_ERROR);
    $full = str_repeat(' ', 256 * 1024 - strlen($full)) . $full;
    checkBatch(http($base, 'POST', $batch, $token, 200, $full), $node,
        array_map(fn ($seq) => [$seq, 201], $sequences));
    check(array_slice(array_column(sqlSamples($pdo, $node), 'seq'), -10) === $sequences,
        'El lote de capacidad maxima no dejo las diez filas.');
    echo "PASS limites inclusivos del lote. Diez entradas y un cuerpo de 256 KiB.\n";
}
