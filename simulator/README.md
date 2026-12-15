# Lab 3 — Simulador de nodos virtuales

Productor HTTP/HTTPS de telemetría v1 para Edge. Cada identidad conserva su secuencia, su configuración y un único original pendiente. Usa Python 3.10.2 o posterior y la biblioteca estándar. Los tres nodos de ejemplo son sintéticos. Los envíos hacia Edge son individuales y la agrupación hacia backend pertenece a Edge.

## Pruebas en Windows

Desde la raíz del repositorio, con OpenSSL 3 en el PATH o con la ruta de su ejecutable en `SIM_TEST_OPENSSL`. Git para Windows incluye uno en `C:\Program Files\Git\usr\bin\openssl.exe`. OpenSSL se usa solo para emitir certificados temporales en las pruebas.

```powershell
$env:SIM_TEST_OPENSSL = 'C:\Program Files\Git\usr\bin\openssl.exe'
py -3.13 -B -m unittest discover -s simulator/tests -v
py -3.10 -B -m unittest discover -s simulator/tests -v
```

La entrega original `c27b58c` pasó 8 pruebas en Python 3.13.5 y 3.10.2. La revisión pasó 21 en ambos intérpretes, incluidas las ocho originales. La suite crea sus propios servidores loopback, usa credenciales ficticias y borra los directorios temporales tras ejecutarse. Comprueba TLS, acuses, repetición idéntica, pérdida de ACK tras terminar el proceso, bloqueo entre procesos, control, cadencia y latencias. El ensayo opcional con Edge compilado se describe al final.

## Ejecución local con el mock

Define los tres valores ficticios siguientes en las dos terminales. Utiliza un puerto libre y verifica que el proceso mock que acabas de iniciar es el que escucha.

```powershell
$env:SIM_TOKEN_VIRTUAL_01 = 'demo_local_01'
$env:SIM_TOKEN_VIRTUAL_02 = 'demo_local_02'
$env:SIM_TOKEN_VIRTUAL_03 = 'demo_local_03'
```

En la primera terminal, inicia el mock.

```powershell
py -3 -B simulator/mock_edge.py --port 18083
```

En la segunda, crea un estado fuera del repositorio y ejecuta el ejemplo.

```powershell
$simDemo = Join-Path $env:TEMP ('Lab3-Sim-' + [guid]::NewGuid())
py -3 -B simulator/simulator.py --config simulator/config.example.json --state-dir $simDemo --initialize --duration 30 --latency-log
```

Con ambos procesos activos puedes consultar estadísticas y acortar el intervalo del primer nodo. Para probar una pérdida de acuse, arma `telemetry_ack_timeout_once` sobre una secuencia futura y comprueba que el reintento obtiene 200. `telemetry_503_once` devuelve 503 antes de aceptar y permite verificar la recuperación con 201.

```powershell
py -3 -B simulator/mock_control.py stats --port 18083
py -3 -B simulator/mock_control.py config --node virtual-01 --interval 1000 --port 18083
py -3 -B simulator/mock_control.py fault --node virtual-01 --seq 8 --mode telemetry_ack_timeout_once --port 18083
```

## Configuración privada y HTTPS

Copia el ejemplo fuera del repositorio. Usa un origen sin credenciales, ruta, consulta ni fragmento. Esta plantilla muestra cómo separar el nombre del certificado de la dirección de conexión. Sustituye los marcadores por el puerto, la IP accesible y la CA que confirme el operador.

```json
{
  "common": {
    "edge_url": "https://telemetry.lab.test:8443",
    "connect_ip": "192.0.2.10",
    "ca_file": "ca-publica-edge.pem",
    "timeout_s": 2,
    "config_poll_seconds": 2,
    "seed": 2026
  },
  "nodes": [
    {"node_id": "virtual-01", "token_env": "SIM_TOKEN_VIRTUAL_01", "initial_interval_ms": 5000, "pattern": "alternate"},
    {"node_id": "virtual-02", "token_env": "SIM_TOKEN_VIRTUAL_02", "initial_interval_ms": 5000, "pattern": "seeded"},
    {"node_id": "virtual-03", "token_env": "SIM_TOKEN_VIRTUAL_03", "initial_interval_ms": 5000, "pattern": "alternate"}
  ]
}
```

- `ca_file` acepta el PEM con la parte **pública** de la CA de confianza, relativa al JSON o absoluta. Obtén ese material por un canal autorizado y verifica su huella con el operador antes de usarlo. Si omites `ca_file`, se usa la confianza del sistema. Las claves de la CA, la clave del servidor y el PFX se quedan en la infraestructura que los custodia.
- `connect_ip` es opcional y solo se admite con HTTPS. El proceso conecta a esa IP literal y conserva `telemetry.lab.test` para Host, SNI y validación de nombre. TLS valida la cadena y la vigencia. La asignación es local al proceso. Si la red de la computadora no llega a Edge, ejecuta el simulador donde exista una ruta permitida o valida desde la laptop en la ventana autorizada.
- HTTP se acepta solo con una IP de loopback o `localhost`, conectado directamente a `127.0.0.1`. El cliente tampoco usa proxies de entorno ni sigue redirecciones. Con HTTPS, cada token de nodo debe ser hexadecimal de 64 caracteres en minúscula. `token_env` contiene el nombre de una variable de proceso, nunca la credencial.
- `initial_interval_ms` acepta un entero entre 1000 y 60000. `pattern` acepta `alternate` o `seeded`. `seed` es un entero en el rango seguro JSON. `timeout_s` controla la espera por operación de socket (0,01–60 s) y `config_poll_seconds`, el intervalo objetivo entre comienzos de sondeo (0,01–3600 s).
- Los intervalos son por nodo. Cada sondeo tiene su propia agenda. Las configuraciones válidas con versión superior se aplican a originales nuevos; uno pendiente conserva el JSON con el que se generó. La cadencia se calcula desde la última generación. Una espera larga por el acuse puede retrasar el siguiente original.

## Aprovisionar los tres nodos para preintegración

El ejecutor `scripts/lab3/vivo.py preintegrar` automatiza el alta en el backend y la verificación en la laptop. El procedimiento siguiente describe el contrato de alta y el entorno privado de `OPERACION-HOTSPOT-LAB3.md`.

1. Elige tres identidades virtuales nuevas y comprueba disponibilidad con la consulta de dispositivos del backend y el inventario privado. Si ya fueron aprovisionadas, recupera sus credenciales y estados originales. Mantén las identidades de placas y las de ejecuciones históricas fuera de este plan.
2. Desde la laptop, haz un `POST /api/v1/devices` al backend configurado con el Bearer administrativo, por HTTPS o por el loopback de backend. El cuerpo lleva `node_id`, `name` y `kind: "virtual"`. Asegura que el cliente no sigue redirecciones. En 201, captura `data.token` directamente en el almacén privado y valida `data.node_id`. Un 200 reutiliza un alta compatible y no devuelve token. Ante 409 o 401/403, revisa identidad o permiso antes de seguir.
3. Añade cada par identidad/token al mapa privado `Edge:Nodes` de la instalación existente. Usa las mismas credenciales, cargadas como variables de proceso, en el simulador. Mantén la credencial administrativa y sus respuestas en una sesión protegida. Para controlar los nodos desde Twin, agrega las identidades autorizadas en el `control_nodes` de la configuración privada de backend, con su credencial de control. Aplica los cambios mediante la guía privada. Coordina una rotación o revocación con los responsables del backend y Edge con el productor detenido. El endpoint de alta no rota tokens.
4. Valida la huella de la CA pública, el nombre TLS y la conectividad al puerto de Edge. Ejecuta primero una ventana corta y contrasta los acuses y los nodos reportados desde las herramientas autorizadas. Comprueba después el cambio de intervalo de un solo nodo en Twin. Conserva esta evidencia de preintegración en su propia ventana.

## Inicio, reanudación y detención

En el primer inicio de **identidades nuevas**, usa `--initialize` con un directorio vacío y privado. Los valores `$simConfig` y `$simState` son rutas elegidas por el operador fuera del repositorio.

```powershell
py -3 -B simulator/simulator.py --config $simConfig --state-dir $simState --initialize --duration 30 --latency-log
py -3 -B simulator/simulator.py --config $simConfig --state-dir $simState --duration 0 --latency-log
```

Usa la segunda orden para reanudar. `--duration 0` ejecuta hasta Ctrl+C, bloqueo de todos los nodos o, con un experimento, hasta completar el plan. Ctrl+C y SIGTERM solicitan detener nuevos ciclos y esperan los trabajos en curso. Conserva el directorio completo y el mismo origen lógico. El proceso toma un bloqueo exclusivo local y comprueba el estado antes de usarlo. Un estado incompleto o inválido obliga a revisar los archivos. Un estado válido del PR original puede adoptarse en modo continuo si se conservan todos los archivos, sin usar `--initialize`. Antes de adoptarlo, verifica que pertenecen al destino configurado. Los estados antiguos con rechazos carecen de diagnóstico recuperable y se detienen para conciliación.

Un 201 o 200 confirma aceptación local durable tras validar `ok`, nodo, secuencia y versión de API. Los timeouts, fallos de conexión, 408, 429, 5xx y acuses incompletos o inválidos conservan el original y reintentan con espera exponencial limitada a 4 s. Un rechazo permanente bloquea ese nodo incluso tras reiniciarlo. Su archivo conserva `blocked` con el original, código, resultado e intento. Cualquier recuperación requiere revisar el diagnóstico y conciliar la secuencia con Edge. Conserva los archivos y las secuencias de identidades existentes.

## Corridas reproducibles para comparar individual y lotes

Parte de dos entornos aislados con bases y estados nuevos. Cambia solo el modo Edge → backend entre corridas. Mantén los mismos nodos, semilla, patrón e intervalo inicial. Añade a la raíz de cada configuración JSON `"experiment": {"originals_per_node": 3}`. La opción admite entre 1 y 100000 originales por nodo, requiere un directorio explícito y restringe el productor a un destino TCP de loopback. El operador debe asegurar que ese destino utiliza instancias y bases experimentales nuevas.

```powershell
py -3 -B simulator/simulator.py --config $simConfig --state-dir $simState --initialize --duration 0 --latency-log
```

Cada nodo genera desde la secuencia 1 en un estado nuevo. En el experimento se fija el intervalo en versión 0 y se omite el sondeo del productor para que una orden remota no modifique el conjunto. Usa una copia nueva del plan en cada entorno. Un reinicio dentro de una corrida usa el mismo estado sin `--initialize`. El orden de llegada de los hilos puede variar; la cadencia objetivo por nodo y el conjunto de originales son reproducibles. Para repetir claves, usa únicamente bases experimentales independientes. La comparación T06 debe medir solicitudes y bytes Edge → backend en ambos modos.

`$simState/.summary.json` identifica el **plan** por SHA-256 del JSON v1 de cada original, en orden de nodo y secuencia. Cada línea usa UTF-8, claves ordenadas, separadores compactos y un LF final. `complete` indica si cada original del plan recibió un acuse v1 válido de Edge. El resumen incluye por nodo `generated`, `ack_201`, `ack_200`, `attempts`, `retries`, `retryable_outcomes`, `rejected`, `pending_seq` y `blocked`. Un original es único por nodo y secuencia. Un mismo original puede reservar varios intentos. La reserva se persiste antes de abrir el socket y una terminación abrupta puede dejar un intento sin resultado registrado. Al adoptar estado anterior, los contadores de intentos comienzan en cero y se mantienen los contadores históricos disponibles.

## Registro opcional de latencias

`--latency-log` crea un archivo `latency-<UTC>-<PID>.jsonl` en el estado privado por cada ejecución. El esquema `simulator.post_latency.v1` contiene `node_id`, `seq`, `attempt` (base 1 por original), `started_utc`, `ended_utc`, `duration_ms`, `tls`, `http_status` (null si faltan cabeceras) y `result`. Los UTC se emiten en ISO 8601. El reloj monotónico mide la duración. Los resultados posibles son `accepted_new`, `accepted_duplicate`, `timeout`, `transport`, `http_transient`, `invalid_ack`, `http_permanent` y `tls_verification`.

La medición empieza antes de ejecutar el POST y termina tras comprobar el cuerpo y el acuse, o al clasificar el fallo. Incluye el establecimiento TCP y el handshake TLS de esa conexión, si aplica, además de la resolución de nombre si corresponde, el envío y la lectura. Excluye la persistencia local de contadores y la espera entre reintentos. El archivo omite tokens y cuerpos JSON. El monitor puede leerlo después y asociar cada intento por `node_id`, `seq` y `attempt` dentro de una corrida. Trata un último renglón truncado o un intento sin registro tras un cierre abrupto como evidencia incompleta. El tiempo acredita solo el tramo simulador → acuse local durable de Edge. La confirmación en MariaDB y las latencias de las placas requieren sus propias mediciones.

## Contraste opcional con Edge

Compila una copia temporal de `edge/Edge.Api` del `main` publicado y proporciona la ruta del DLL a la prueba. Requiere .NET 10 y OpenSSL. La prueba arranca Kestrel HTTPS en loopback con CA temporal, SQLite nueva y backend simulado de configuración. Comprueba tres nodos, filas nuevas, duplicados sin insertar y cambio de intervalo de un solo nodo.

```powershell
$edgeTemp = Join-Path $env:TEMP ('Lab3-Edge-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $edgeTemp | Out-Null
git archive --output="$edgeTemp\edge.zip" 684d832 edge/Edge.Api
Expand-Archive -LiteralPath "$edgeTemp\edge.zip" -DestinationPath $edgeTemp
$edgeProject = Join-Path $edgeTemp 'edge\Edge.Api\Edge.Api.csproj'
dotnet build $edgeProject -c Release
$edgeDll = Join-Path $edgeTemp 'edge\Edge.Api\bin\Release\net10.0\Edge.Api.dll'
py -3.13 -B simulator/tests/integration_edge.py $edgeDll
```

La prueba usa SQLite y versiones de configuración de una instancia aislada. La campaña utiliza `scripts/lab3/`, que registra cada ventana con su alcance.
