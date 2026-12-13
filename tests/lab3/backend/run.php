<?php
declare(strict_types=1);

if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}

require dirname(__DIR__, 3) . '/src/bootstrap.php';
require __DIR__ . '/http.php';
require __DIR__ . '/edge.php';

function check(bool $condition, string $message): void
{
    if (!$condition) {
        throw new RuntimeException($message);
    }
}

function waitFor(callable $probe, string $label, float $seconds = 12): mixed
{
    $deadline = microtime(true) + $seconds;
    do {
        $result = $probe();
        if ($result !== null && $result !== false) {
            return $result;
        }
        usleep(100000);
    } while (microtime(true) < $deadline);
    throw new RuntimeException($label);
}

function startProcess(array $args, string $cwd, string $log, ?array $env = null)
{
    $process = proc_open($args, [
        ['file', 'NUL', 'r'], ['file', $log . '.out', 'a'], ['file', $log . '.err', 'a'],
    ], $pipes, $cwd, $env, ['bypass_shell' => true]);
    check(is_resource($process), 'No se pudo iniciar ' . basename($args[0]));
    return $process;
}

function stopProcess($process): void
{
    if (is_resource($process)) {
        proc_terminate($process);
        proc_close($process);
    }
}

function runProcess(array $args, string $cwd, string $log): void
{
    $process = startProcess($args, $cwd, $log);
    $exit = proc_close($process);
    if (in_array(basename($args[1] ?? ''), ['c1-http.php', 'c1-concurrency.php', 'c2-http.php'], true)) {
        echo file_get_contents($log . '.out');
        if ($exit !== 0) {
            foreach (file($log . '.err', FILE_IGNORE_NEW_LINES) as $line) {
                if (str_starts_with($line, 'FAIL:')) {
                    echo preg_replace('/[a-f0-9]{64}/i', '<redactado>', $line) . "\n";
                }
            }
        }
    }
    check($exit === 0, basename($args[1] ?? $args[0]) . ' termino con codigo ' . $exit);
}

function localPort(int $port, bool $fallback = false): int
{
    $socket = @stream_socket_server('tcp://127.0.0.1:' . $port);
    if ($socket === false && $fallback) {
        return localPort(0);
    }
    check($socket !== false, "Puerto $port ocupado o sin permiso de escucha en loopback.");
    $address = stream_socket_get_name($socket, false);
    fclose($socket);
    return (int) substr(strrchr($address, ':'), 1);
}

function startPhp(string $repository, string $work, int $port): mixed
{
    return startProcess([PHP_BINARY, '-d', 'display_errors=0', '-d', 'display_startup_errors=0',
        '-d', "sys_temp_dir=$work", '-d', "upload_tmp_dir=$work", '-S', "127.0.0.1:$port", '-t', 'public', 'public/index.php'],
        $repository, "$work/php-$port");
}

function privateJson(string $path, array $data): void
{
    check(file_put_contents($path, json_encode($data, JSON_THROW_ON_ERROR)) !== false, 'Escritura privada fallida.');
}

function provision(PDO $root, string $repository, string $work, int $port): array
{
    $password = bin2hex(random_bytes(32));
    $secrets = [];
    foreach (['admin', 'read', 'control', 'esp32-01', 'esp32-02'] as $name) {
        $secrets[$name] = bin2hex(random_bytes(32));
    }
    $hash = static fn (string $name): string => 'sha256:' . hash('sha256', $secrets[$name]);
    $root->exec('CREATE DATABASE lab3 CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
    $root->exec('USE lab3');
    $schema = file_get_contents("$repository/sql/schema.sql");
    $start = strpos($schema, 'SET time_zone');
    check($start !== false, 'No se encontro el inicio de las tablas v1.');
    $root->exec(substr($schema, $start));
    check($root->query('SELECT COUNT(*) FROM events')->fetchColumn() === 0, 'Esquema v1 incompleto.');

    $device = $root->prepare('INSERT INTO devices (node_id, name, token_hash) VALUES (?, ?, ?)');
    foreach (['esp32-01', 'esp32-02'] as $name) {
        $device->execute([$name, $name, $hash($name)]);
    }
    $root->exec("INSERT INTO telemetry (device_id, seq, value)
        SELECT id, 1, 1 FROM devices WHERE node_id = 'esp32-01'");
    $migration = file_get_contents("$repository/sql/lab3-backend.sql");
    $root->exec($migration);
    $root->exec($migration);
    $root->exec("CREATE USER 'lab3_backend'@'localhost' IDENTIFIED BY " . $root->quote($password));
    $root->exec("GRANT SELECT, INSERT, UPDATE ON lab3.* TO 'lab3_backend'@'localhost'");

    $config = "$work/config";
    check(mkdir($config), 'No se pudo crear el directorio privado.');
    $database = ['host' => '127.0.0.1', 'port' => $port, 'database' => 'lab3',
        'username' => 'lab3_backend', 'password' => $password];
    check(file_put_contents("$config/database.local.php", '<?php return ' . var_export($database, true) . ';') !== false,
        'No se pudo configurar la base privada.');
    privateJson("$config/admin.local.json", ['token_hash' => $hash('admin')]);
    privateJson("$config/twin.local.json", [
        'read_token_hash' => $hash('read'), 'control_token_hash' => $hash('control'),
        'control_nodes' => ['virtual-backend', 'virtual-edge', 'missing-node'],
    ]);
    putenv("LAB3_BACKEND_CONFIG_DIR=$config");
    $pdo = Lab2\Database::connect();
    check((new Lab2\DeviceRepository($pdo))->authenticate($secrets['esp32-01'])['node_id'] === 'esp32-01'
        && $pdo->query('SELECT COUNT(*) FROM telemetry WHERE seq = 1')->fetchColumn() === 1,
        'La migracion no conservo la muestra o el token previos.');
    echo "PASS migracion repetible, credencial y muestra v1 previas conservadas.\n";
    return [$pdo, $secrets];
}

function legacyTests(string $repo, string $work, string $base, array $secrets): void
{
    $copy = "$work/legacy";
    foreach ([$copy, "$copy/src", "$copy/tests", "$copy/config"] as $directory) {
        check(mkdir($directory), 'No se pudo aislar la regresion historica.');
    }
    foreach (glob("$repo/src/*.php") as $source) {
        check(copy($source, "$copy/src/" . basename($source)), 'Copia de fuente fallida.');
    }
    privateJson("$copy/config/admin.local.json", ['token' => $secrets['admin']]);
    privateJson("$copy/config/test-tokens.local.json", array_intersect_key($secrets, array_flip(['esp32-01', 'esp32-02'])));
    foreach (['HttpEvidence.php', 'c1-http.php', 'c1-concurrency.php', 'c2-http.php'] as $name) {
        check(copy("$repo/tests/$name", "$copy/tests/$name"), 'Copia de regresion fallida.');
    }
    // POST now registers a node. Exercise C2's unsupported-method assertion with PATCH.
    $c2 = file_get_contents("$copy/tests/c2-http.php");
    $c2 = str_replace("status('POST', '/api/v1/devices', \$admin, 405);",
        "status('PATCH', '/api/v1/devices', \$admin, 405);", $c2, $changed);
    check($changed === 1 && file_put_contents("$copy/tests/c2-http.php", $c2) !== false,
        'No se pudo adaptar en la copia la comprobacion historica del metodo no permitido.');
    runProcess([PHP_BINARY, "$copy/tests/c1-http.php", $base], $copy, "$work/c1-http");
    runProcess([PHP_BINARY, "$copy/tests/c1-concurrency.php"], $copy, "$work/c1-concurrency");
    runProcess([PHP_BINARY, "$copy/tests/c2-http.php", $base], $copy, "$work/c2-http");
}

function removeWork(string $work): void
{
    $target = realpath($work);
    $parent = realpath(sys_get_temp_dir());
    if ($target === false || $parent === false || dirname($target) !== $parent
        || !preg_match('/\Alab3-backend-[a-f0-9]{16}\z/', basename($target))) {
        return;
    }
    $files = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($target, FilesystemIterator::SKIP_DOTS),
        RecursiveIteratorIterator::CHILD_FIRST);
    foreach ($files as $entry) {
        $path = $entry->getPathname();
        if ($entry->isDir() && !$entry->isLink()) {
            @rmdir($path);
        } else {
            @unlink($path);
        }
    }
    @rmdir($target);
}

$repo = dirname(__DIR__, 3);
$work = rtrim(sys_get_temp_dir(), '\\/') . '/lab3-backend-' . bin2hex(random_bytes(8));
$maria = rtrim(getenv('LAB3_MARIADB_BIN') ?: 'C:/xampp/mysql/bin', '\\/');
$root = $database = $php = $phpPeer = null;
$created = false;
$exit = 1;
try {
    check(PHP_OS_FAMILY === 'Windows' && !array_diff(array_slice($argv, 1), ['--edge']),
        'Uso en Windows: php tests/lab3/backend/run.php [--edge]');
    $phpPort = localPort((int) (getenv('LAB3_TEST_HTTP_PORT') ?: 18083));
    $mariaPort = localPort((int) (getenv('LAB3_TEST_DB_PORT') ?: 3307));
    $peerPort = localPort(0);
    check($created = mkdir($work), 'No se pudo crear el entorno temporal.');
    runProcess(["$maria/mysql_install_db.exe", "--datadir=$work/data", "--port=$mariaPort", '--silent'],
        $work, "$work/mariadb-install");
    $rootPassword = bin2hex(random_bytes(32));
    check(file_put_contents("$work/init.sql", "ALTER USER 'root'@'localhost' IDENTIFIED BY '$rootPassword';\n") !== false,
        'No se pudo preparar el inicio privado de MariaDB.');
    $database = startProcess(["$maria/mysqld.exe", '--no-defaults', "--datadir=$work/data", '--bind-address=127.0.0.1',
        "--port=$mariaPort", "--init-file=$work/init.sql", "--log-error=$work/mariadb.log",
        "--pid-file=$work/mariadb.pid", '--innodb-buffer-pool-size=32M'], $work, "$work/mariadb");
    $root = waitFor(static function () use ($mariaPort, $rootPassword): ?PDO {
        try {
            return new PDO("mysql:host=127.0.0.1;port=$mariaPort;charset=utf8mb4", 'root', $rootPassword,
                [PDO::ATTR_TIMEOUT => 1, PDO::ATTR_EMULATE_PREPARES => true, PDO::ATTR_STRINGIFY_FETCHES => false]);
        } catch (PDOException) {
            return null;
        }
    }, 'MariaDB aislada no acepto la conexion inicial.', 20);
    unlink("$work/init.sql");
    printf("MariaDB %s en 127.0.0.1:%d y PHP %s en 127.0.0.1:%d.\n",
        $root->query('SELECT VERSION()')->fetchColumn(), $mariaPort, PHP_VERSION, $phpPort);
    [$pdo, $secrets] = provision($root, $repo, $work, $mariaPort);
    $base = "http://127.0.0.1:$phpPort";
    $peer = "http://127.0.0.1:$peerPort";
    $php = startPhp($repo, $work, $phpPort);
    $phpPeer = startPhp($repo, $work, $peerPort);
    foreach ([$base, $peer] as $url) {
        waitFor(fn () => httpStatus($url, 'GET', '/api/v1/twin/nodes', $secrets['read']) === 200,
            'PHP aislado no devolvio una consulta Twin valida.');
    }
    backendTests($pdo, $root, $base, $peer, $secrets);
    legacyTests($repo, $work, $base, $secrets);
    if (in_array('--edge', $argv, true)) {
        edgeTests($pdo, $base, $repo, $work, $secrets, $php);
    }
    $exit = 0;
} catch (Throwable $error) {
    $message = get_class($error) === RuntimeException::class ? $error->getMessage() : get_class($error);
    fwrite(STDERR, "FAIL {$error->getFile()}:{$error->getLine()} $message\n");
} finally {
    stopProcess($phpPeer);
    stopProcess($php);
    if ($root instanceof PDO) {
        try {
            $root->exec('SHUTDOWN');
            proc_close($database);
            $database = null;
        } catch (PDOException) {
            // The isolated process is terminated below if graceful shutdown fails.
        }
    }
    stopProcess($database);
    if ($created) {
        removeWork($work);
    }
}
exit($exit);
