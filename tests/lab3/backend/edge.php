<?php
declare(strict_types=1);

function edgeTests(PDO $pdo, string $backend, string $repo, string $work, array $secrets, &$php): void
{
    $node = 'virtual-edge';
    $token = registerNode($backend, $secrets['admin'], $node);
    $port = localPort(18084, fallback: true);
    $origin = "http://127.0.0.1:$port";
    $sqlitePath = "$work/edge.sqlite";
    $entry = "$repo/edge/Edge.Api/bin/Release/net10.0/Edge.Api.dll";
    check(is_file($entry), 'Compila Edge.Api en Release antes de usar --edge.');
    $env = getenv();
    $env["Edge__Nodes__$node"] = $token;
    $env['Edge__DatabasePath'] = $sqlitePath;
    $env['Edge__Delivery__Enabled'] = 'true';
    $env['Edge__Delivery__BackendUrl'] = $backend;
    $env['Edge__Delivery__BatchSize'] = '2';
    $env['Edge__Delivery__BatchWaitMilliseconds'] = '2000';
    $env['Edge__ConfigurationSync__Enabled'] = 'true';
    $env['Edge__ConfigurationSync__PollMilliseconds'] = '200';
    $env['Edge__Delivery__PollMilliseconds'] = '100';
    $env['Logging__LogLevel__Default'] = 'Information';
    $start = static function (string $mode) use ($env, $entry, $origin, $work) {
        $env['Edge__Delivery__Mode'] = $mode;
        return startProcess(['dotnet', $entry, '--urls', $origin], dirname($entry), "$work/edge-$mode", $env);
    };

    $telemetry = '/api/v1/telemetry';
    $config = '/api/v1/device/config';
    $control = "/api/v1/twin/nodes/$node/config";
    $original = ['pir_simulated' => true, 'pir_source' => 'virtual', 'config_version' => 0, 'interval_ms' => 5000];
    $edge = null;
    try {
        $edge = $start('Individual');
        waitFor(fn () => httpStatus($origin, 'GET', $config, $token) === 200,
            'Edge individual no sincronizo la configuracion inicial.');
        check(http($origin, 'GET', $config, $token, 200)['data'] === [
            'node_id' => $node, 'version' => 0, 'interval_ms' => 5000,
        ], 'Edge obtuvo un estado inicial distinto.');
        $receipt = http($origin, 'POST', $telemetry, $token, 201, sample($node, 1, $original));
        check($receipt['data']['node_id'] === $node && $receipt['data']['seq'] === 1
            && $receipt['data']['state'] === 'queued', 'Edge no acuso la aceptacion individual.');
        waitFor(fn () => edgeDelivered($sqlitePath, $node) === [1],
            'Edge no valido el acuse individual del backend.');
        check(array_column(sqlSamples($pdo, $node), 'seq') === [1], 'La muestra individual no llego a MariaDB.');
        echo "PASS Edge real individual. Secuencia 1 en estado Delivered y una fila MariaDB.\n";
        stopProcess($edge);
        $edge = null;

        $edge = $start('Batch');
        waitFor(fn () => httpStatus($origin, 'GET', $config, $token) === 200, 'Edge por lotes no inicio.');
        foreach ([2, 3] as $seq) {
            $receipt = http($origin, 'POST', $telemetry, $token, 201, sample($node, $seq, $original));
            check($receipt['data']['node_id'] === $node && $receipt['data']['seq'] === $seq
                && $receipt['data']['state'] === 'queued', 'Edge no acuso una entrada del lote.');
        }
        waitFor(fn () => edgeDelivered($sqlitePath, $node) === [1, 2, 3],
            'Edge no valido los acuses del lote.');
        $rows = sqlSamples($pdo, $node);
        $expectedExtensions = Lab2\TelemetryService::canonical((object) $original);
        foreach ($rows as $row) {
            check((int) $row['value'] === 1 && $row['extensions'] === $expectedExtensions,
                'MariaDB cambio el contenido v1 reenviado.');
        }
        $log = file_get_contents("$work/edge-Batch.out");
        check(array_column($rows, 'seq') === [1, 2, 3]
            && str_contains($log, "Solicitud de entrega Batch para $node: 2 muestras"), 'Faltan las filas o el envio agrupado.');
        echo "PASS Edge real por lotes. Una solicitud de 2 muestras, secuencias 2/3 Delivered y tres filas totales en MariaDB.\n";

        $desired = http($backend, 'PUT', $control, $secrets['control'], 200, ['interval_ms' => 2900])['data'];
        check($desired === ['node_id' => $node, 'version' => 1, 'interval_ms' => 2900], 'PUT Edge de prueba invalido.');
        waitFor(fn () => edgeConfiguration($origin, $token, $desired, false), 'Edge real no obtuvo la nueva version.');
        $sqlite = new PDO('sqlite:' . $sqlitePath);
        $query = $sqlite->prepare('SELECT version, interval_ms FROM node_configurations WHERE node_id = ?');
        $query->execute([$node]);
        check($query->fetch(PDO::FETCH_ASSOC) === ['version' => 1, 'interval_ms' => 2900], 'SQLite no conservo el nuevo deseado.');
        $query = $sqlite = null;

        $view = twinNode($backend, $secrets['read'], $node);
        check($view['desired'] === ['version' => 1, 'interval_ms' => 2900] && $view['reported'] === [
            'version' => 0, 'interval_ms' => 5000,
        ], 'El sondeo de Edge no representa una aplicacion en el productor.');
        stopProcess($php);
        $php = null;
        stopProcess($edge);
        $edge = null;
        $edge = $start('Batch');
        waitFor(fn () => edgeConfiguration($origin, $token, $desired, true),
            'Edge no sirvio la nueva configuracion en cache tras reiniciar sin backend.');
        echo "PASS Edge real obtuvo 1/2900 y devolvio esa version desde SQLite tras reiniciar con PHP detenido.\n";
    } finally {
        stopProcess($edge);
    }
}

function edgeDelivered(string $path, string $node): array
{
    $sqlite = new PDO('sqlite:' . $path);
    $query = $sqlite->prepare("SELECT seq FROM telemetry_messages WHERE node_id = ? AND status = 'Delivered' ORDER BY seq");
    $query->execute([$node]);
    return $query->fetchAll(PDO::FETCH_COLUMN);
}

function edgeConfiguration(string $base, string $token, array $desired, bool $cached): bool
{
    $handle = requestHandle($base, 'GET', '/api/v1/device/config', $token);
    $raw = curl_exec($handle);
    if (curl_getinfo($handle, CURLINFO_RESPONSE_CODE) !== 200 || !is_string($raw)) {
        return false;
    }
    $body = responseBody($raw, 200);
    return $body['data'] === $desired && ($body['meta']['cached'] ?? false) === $cached;
}
