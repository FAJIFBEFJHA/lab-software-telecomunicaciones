# Backend Lab 3

PHP 8.2 con PDO MySQL y MariaDB 10.4. Las rutas HTTP v1 sirven telemetría individual y por lotes, registro de nodos, configuración deseada y consulta para Digital Twin. [Issue #1](https://github.com/FAJIFBEFJHA/lab-software-telecomunicaciones/issues/1) · [Issue #5](https://github.com/FAJIFBEFJHA/lab-software-telecomunicaciones/issues/5)

## Instalación local

Ejecutar desde la raíz del repositorio en PowerShell 5.1. Usar un directorio privado fuera del repositorio, con acceso limitado a la cuenta operadora. Los puertos son MariaDB `3307` y PHP `18083`, ambos en `127.0.0.1`.

~~~powershell
$maria = 'C:\xampp\mysql\bin'
$php = 'C:\xampp\php\php.exe'
$private = 'C:\DatosPrivados\lab3-backend'  # Ruta privada propia
New-Item -ItemType Directory -Path $private
New-Item -ItemType Directory -Path "$private\tmp"
& "$maria\mysql_install_db.exe" "--datadir=$private\data" --port=3307
~~~

Crear `root-init.sql` en ese directorio con una contraseña de root propia para esta instancia. Una cadena hexadecimal aleatoria evita problemas de escape en SQL.

~~~sql
ALTER USER 'root'@'localhost' IDENTIFIED BY '<contraseña aleatoria propia>';
~~~

Iniciar MariaDB con `--no-defaults` para aislar los ajustes de XAMPP. En reinicios posteriores se omite `--init-file`. Retirar el archivo de inicio privado después de comprobar el acceso con la contraseña.

~~~powershell
& "$maria\mysqld.exe" --no-defaults "--datadir=$private\data" --bind-address=127.0.0.1 --port=3307 "--init-file=$private\root-init.sql" "--log-error=$private\mariadb.log"
~~~

En otra consola definir de nuevo `$private`, `$php` y `$maria`. Guardar el siguiente SQL como `create-lab3.sql` en el directorio privado. Usar una contraseña aleatoria distinta de la de root.

~~~sql
CREATE DATABASE lab3 CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'lab3_backend'@'localhost' IDENTIFIED BY '<contraseña aleatoria propia>';
GRANT SELECT, INSERT, UPDATE ON lab3.* TO 'lab3_backend'@'localhost';
~~~

Para una base nueva, aplicar solo el DDL de tablas v1 a `lab3`, luego la migración. Cada comando solicita la contraseña de root.

~~~powershell
$dbConnection = @('--no-defaults', '--protocol=TCP', '--host=127.0.0.1', '--port=3307', '--user=root', '--password')
Get-Content -Raw "$private\create-lab3.sql" | & "$maria\mysql.exe" @dbConnection
if ($LASTEXITCODE -ne 0) { throw 'Error al crear la base dedicada' }
$schema = Get-Content -Raw sql/schema.sql
$tablesAt = $schema.IndexOf('SET time_zone')
if ($tablesAt -lt 0) { throw 'No se encontró el DDL v1' }
$schema.Substring($tablesAt) | & "$maria\mysql.exe" @dbConnection --database=lab3
if ($LASTEXITCODE -ne 0) { throw 'Error al crear las tablas v1' }
Get-Content -Raw sql/lab3-backend.sql | & "$maria\mysql.exe" @dbConnection --database=lab3
if ($LASTEXITCODE -ne 0) { throw 'Error al migrar las tablas' }
~~~

Para una base dedicada que ya contiene las tablas v1, ejecutar únicamente la migración. Añade `kind`, `config_version` e `interval_ms` en `devices`. Los nodos v1 obtienen `physical`, versión `0` e intervalo `5000`. Se conservan los IDs, hashes, registros y restricciones de unicidad existentes. La consulta Twin aprovecha el índice `(device_id, seq)`. La API histórica de configuraciones genéricas sigue usando `configurations`. Seleccionar siempre `lab3` al migrar. `schema.sql` y `seed.sql` completos apuntan al Laboratorio 2.

## Configuración privada

En `$private` guardar `database.local.php` con la contraseña de la cuenta dedicada.

~~~php
<?php
return [
    'host' => '127.0.0.1',
    'port' => 3307,
    'database' => 'lab3',
    'username' => 'lab3_backend',
    'password' => '<contraseña privada de la cuenta>',
];
~~~

Las tres credenciales de operación son tokens de 32 bytes aleatorios codificados como 64 hex minúsculas. Guardar el valor original en el almacén privado de su consumidor. PHP recibe los hashes con prefijo `sha256:`.

| Archivo privado | Campos |
| --- | --- |
| `admin.local.json` | `token_hash` del administrador |
| `twin.local.json` | `read_token_hash`, `control_token_hash` y `control_nodes`, lista de identidades exactas habilitadas para cambiar el intervalo |

Este ejemplo escribe los hashes sin imprimir los valores originales. Ajustar `control_nodes` a las identidades que administrará el operador. Guardar las tres variables de token en un almacén privado antes de cerrar la consola.

~~~powershell
function New-Lab3Token {
    $bytes = New-Object byte[] 32
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    return ([BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant())
}
function Get-Lab3Hash([string] $token) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { $digest = $sha.ComputeHash([Text.Encoding]::ASCII.GetBytes($token)) } finally { $sha.Dispose() }
    return 'sha256:' + [BitConverter]::ToString($digest).Replace('-', '').ToLowerInvariant()
}
$adminToken = New-Lab3Token
$twinReadToken = New-Lab3Token
$twinControlToken = New-Lab3Token
@{token_hash = (Get-Lab3Hash $adminToken)} |
    ConvertTo-Json -Compress | Set-Content -Encoding ASCII "$private\admin.local.json"
@{read_token_hash = (Get-Lab3Hash $twinReadToken); control_token_hash = (Get-Lab3Hash $twinControlToken); control_nodes = @('virtual-01')} |
    ConvertTo-Json -Compress | Set-Content -Encoding ASCII "$private\twin.local.json"
$env:LAB3_BACKEND_CONFIG_DIR = $private
& $php -d display_errors=0 -d display_startup_errors=0 -d "sys_temp_dir=$private\tmp" -d "upload_tmp_dir=$private\tmp" -S 127.0.0.1:18083 -t public public/index.php
~~~

`LAB3_BACKEND_CONFIG_DIR` selecciona el directorio de credenciales y conexión. Sin la variable se usa la ubicación histórica `config/`. El PHP de XAMPP usa un directorio temporal escribible para cuerpos grandes. Para tráfico de red con credenciales, publicar solo `public/` detrás de HTTPS y conservar la verificación TLS.

### Aprovisionamiento de nodos

Desde una consola operadora con el token administrativo ya cargado, capturar la respuesta de un alta autorizada. Entregar el token por canal privado al productor y a Edge.

~~~powershell
$backend = 'http://127.0.0.1:18083'
$registration = @{node_id = 'virtual-01'; name = 'Virtual 01'; kind = 'virtual'} | ConvertTo-Json -Compress
$parameters = @{Method = 'Post'; Uri = "$backend/api/v1/devices"; ContentType = 'application/json'; Headers = @{Authorization = "Bearer $adminToken"}; Body = $registration}
$created = Invoke-RestMethod @parameters
$nodeToken = $created.data.token
~~~

Las altas compatibles posteriores devuelven la ficha sin token. Si se pierde el acuse de alta, usar el procedimiento de rotación. Para revocar, asignar `NULL` a `devices.token_hash` de la identidad exacta. Para rotar, pausar productor y entrega Edge, generar un token nuevo, actualizar el hash en la base dedicada mediante una sentencia parametrizada y aprovisionar el valor original en ambos procesos antes de reanudar. Conservar la identidad, sus secuencias y sus pendientes. Para rotar credenciales de operadores, reemplazar el hash correspondiente en la configuración privada y actualizar el consumidor. Vaciar `control_nodes` deshabilita las escrituras Twin.

## Endpoints y permisos

Todas las credenciales usan `Authorization: Bearer <token>`. Las respuestas JSON incluyen `ok`, `data` o `error` y `meta.api_version="v1"`. Las escrituras reciben JSON.

| Método y ruta | Permiso | Contrato |
| --- | --- | --- |
| `POST /api/v1/telemetry` | Token del nodo | Muestra v1 de hasta 16 KiB. 201 insertada, 200 duplicada idéntica, 409 conflicto, 422 inválida. |
| `POST /api/v1/devices` | Administrador | `node_id`, `name` y `kind` (`physical` o `virtual`). 201 con ficha y `token`, 200 con ficha si coincide, 409 si cambian nombre o tipo. |
| `POST /api/v1/telemetry/batch` | Token del nodo | Objeto `{"messages":[…]}` con 1 a 10 muestras, hasta 16 KiB por valor JSON de muestra y 256 KiB de cuerpo total. HTTP 200 con `data.node_id` y `data.results[]` de `{index,seq,status}`. |
| `GET /api/v1/device/config` | Token del nodo | 200 con `{node_id,version,interval_ms}` del nodo autenticado. |
| `PUT /api/v1/twin/nodes/{node_id}/config` | Token de control y nodo en `control_nodes` | `{"interval_ms":2000}`. 200 con `{node_id,version,interval_ms}` ya persistido. 404 si falta el nodo permitido, 422 fuera de rango o tipo. |
| `GET /api/v1/twin/nodes` | Token de lectura | 200 con la lista de nodos registrados y su última muestra por secuencia. |

Una credencial ausente o desconocida devuelve 401. Un permiso incorrecto o una identidad incompatible devuelve 403. Las consultas históricas de dispositivos, eventos, historial por ID interno y el PUT genérico conservan sus permisos de Lab 2.

Antes de escribir se comprueba que cada entrada declara la identidad autenticada. Un nodo distinto devuelve 403. Identidad ausente o inválida y límites excedidos devuelven 422 global. El JSON malformado devuelve 400. Cada entrada de un lote admitido usa una transacción independiente. `index` comienza en cero. `seq` es el entero v1 o `null` si no se reconoce. Los estados 201 y 200 acreditan persistencia. 409 y 422 indican errores permanentes de esa entrada. 500 señala fallo temporal.

## Conectar Edge

Con `$nodeToken` cargado desde el alta o su almacén privado, configurar el proceso Edge. El mismo Bearer autentica productor → Edge y Edge → backend para ese nodo.

~~~powershell
Set-Item -LiteralPath 'Env:Edge__Nodes__virtual-01' -Value $nodeToken
$env:Edge__DatabasePath = "$private\edge.sqlite"
$env:Edge__Delivery__Enabled = 'true'
$env:Edge__Delivery__BackendUrl = 'http://127.0.0.1:18083'
$env:Edge__ConfigurationSync__Enabled = 'true'
$env:Edge__Delivery__Mode = 'Individual'
dotnet run --project .\edge\Edge.Api\Edge.Api.csproj -c Release --no-build
~~~

Para usar lotes, reiniciar Edge con `Edge__Delivery__Mode=Batch`. Los productores siguen enviando muestras individuales a Edge. `queued` acredita recepción durable en SQLite. Edge marca `Delivered` cuando valida el acuse definitivo de PHP/MariaDB.

## Contrato para la fachada de Digital Twin

Configurar en el servidor de la fachada el origen de PHP y dos credenciales privadas independientes. Usar la de lectura para consultas periódicas y la de control para cambios autorizados del operador en sus nodos. El navegador se comunica con la fachada mediante su sesión y los Bearer permanecen del lado servidor. Para una sesión basada en cookies, proteger el control contra CSRF.

Respuesta de lectura ilustrativa

~~~json
{
  "ok": true,
  "data": [
    {
      "node_id": "virtual-01",
      "kind": "virtual",
      "value": 1,
      "seq": 12,
      "pir_simulated": true,
      "received_at": "2026-12-13T20:00:00.000000Z",
      "desired": {"version": 1, "interval_ms": 2000},
      "reported": {"version": 0, "interval_ms": 5000}
    }
  ],
  "meta": {"api_version": "v1"}
}
~~~

`received_at` es la recepción en MariaDB en UTC. Permite calcular la antigüedad con un umbral configurable. Si faltan muestras, `value`, `seq`, `pir_simulated` y `received_at` son `null`. `reported` se obtiene de `extensions.config_version` e `extensions.interval_ms` de la muestra de mayor secuencia. Si falta un dato válido, `reported` es `null`. Una entrega atrasada de menor secuencia no cambia la lectura vigente.

El intervalo deseado admite enteros de 1000 a 60000 ms. Por nodo comienza en versión `0` con intervalo `5000`. Un PUT repetido para el mismo intervalo conserva la versión. Los cambios concurrentes se serializan mediante bloqueo de fila. El PUT 200 acredita la escritura del deseado. La fachada muestra desconocido sin reporte, pendiente si difiere del deseado y sincronizado si coinciden versión e intervalo en una lectura autorizada.

## Verificación reproducible

Desde la raíz. Requiere PHP con PDO MySQL y cURL, PDO SQLite para `--edge`, los binarios de MariaDB XAMPP y .NET 10 con los paquetes de Edge restaurados.

~~~powershell
$php = 'C:\xampp\php\php.exe'
$env:EDGE_PHP_EXECUTABLE = $php
dotnet test .\edge\Edge.Tests\Edge.Tests.csproj -c Release --no-restore
& $php tests/lab3/backend/run.php --edge
~~~

El script inicia una instancia nueva de MariaDB y dos procesos PHP en loopback con directorios temporales. Ejecuta el ensayo Edge real en un proceso aparte con SQLite propia. Elimina el entorno temporal al terminar. Se admiten `LAB3_MARIADB_BIN`, `LAB3_TEST_DB_PORT` y `LAB3_TEST_HTTP_PORT` si las ubicaciones o puertos habituales están ocupados.

## Resultados del 13/12/2026

La regresión de Edge en .NET 10 aprobó **120 de 120** pruebas, incluida `TelemetryPhpParityTests.ComparesValidationAndNormalizedExtensionsWithHistoricalPhp` con PHP 8.2.12.

Con PHP 8.2.12 y MariaDB 10.4.32 en loopback se verificaron los siguientes resultados.

| Prueba | Resultado observado |
| --- | --- |
| Migración | Dos aplicaciones consecutivas. Se conservaron el token y la fila de telemetría v1 de la fixture previa. |
| Registro | 201 y hash almacenado, 200 en repetición compatible, 409 por cambio de nombre o tipo y denegaciones 401/403. |
| Telemetría | 201/200/409 individuales y una sola fila por clave. Lotes completos, repetidos y parciales con acuses por entrada. Se admitieron diez muestras en un cuerpo de 256 KiB y una muestra de 16 KiB. Identidades mezcladas, ausentes y exceso de tamaño se rechazaron sin escrituras. |
| Fallo de almacenamiento | Un fallo de inserción de MariaDB produjo 500 para esa entrada. Las otras dos obtuvieron 201 y se comprobaron mediante SELECT. |
| Configuración y Twin | Rango inclusivo de 1000 a 60000 ms. Dos cambios simultáneos devolvieron versiones 3 y 4. Dos PUT iguales concurrentes devolvieron 5 y 5. Se verificaron permisos, nulos iniciales, llegada en UTC, privacidad y reportes por secuencia. |
| API histórica | `c1-http.php`, `c1-concurrency.php` y `c2-http.php` aprobados. C1 concurrente obtuvo una creación y tres duplicados. La copia temporal de C2 verifica el 405 de `/devices` con PATCH porque POST es ahora el alta. |
| Edge real, integración preliminar | Secuencia 1 entregada en modo individual. Secuencias 2 y 3 en una solicitud por lotes. Edge marcó las tres como `Delivered` y se verificaron tres filas en MariaDB. El PUT guardó versión 1 e intervalo 2900 ms. Edge los obtuvo, los guardó en SQLite y sirvió la caché tras reiniciar con PHP detenido. |

El ensayo preliminar cubre Edge y backend con un cliente HTTP de prueba. La integración de los cinco módulos y la campaña T01–T07 del sistema completo siguen pendientes.

## Archivos para la exposición

| Archivo | Funciones y responsabilidad |
| --- | --- |
| `src/ApiController.php` y `src/Lab3Controller.php` | `handle` y `dispatch` encaminan las rutas v1 y conservan el formato HTTP. |
| `src/ApiInput.php` | `jsonBody` aplica el máximo de bytes y valida el objeto JSON de entrada. |
| `src/RestAuth.php` y `src/PrivateConfig.php` | `authenticate` y `twinPrincipal` resuelven credenciales y el ámbito de control. `path` ubica la configuración privada. |
| `src/DeviceRepository.php` | `register` compara altas repetidas, crea el token y guarda su hash. |
| `src/TelemetryController.php`, `src/TelemetryService.php` y `src/TelemetryBatch.php` | `handle` atiende C1. `receive` en el servicio valida y deduplica dentro de la transacción. `receive` del lote valida el conjunto y devuelve acuses por entrada. |
| `src/TwinRepository.php` | `configuration` lee el deseado. `putConfiguration` lo versiona bajo bloqueo. `nodes` proyecta la última muestra y el reportado. |
| `sql/lab3-backend.sql` y `src/Database.php` | Migración aditiva y conexión a MariaDB con sesión UTC. |
| `tests/lab3/backend/` | `run.php` aprovisiona y ejecuta las regresiones. `http.php` comprueba el contrato HTTP y MariaDB. `edge.php` verifica el intercambio con Edge real. |
