# Edge · Laboratorio 3

Edge recibe telemetría JSON v1 por HTTP/HTTPS, acusa su persistencia local en SQLite, calcula ventanas por nodo y entrega los originales en modo individual o por lotes. También consulta el intervalo deseado de cada nodo y lo pone a disposición de los productores. El acuse definitivo se registra después de validar la respuesta del backend. [Interfaces comunes](https://github.com/FAJIFBEFJHA/lab-software-telecomunicaciones/issues/1) · [Alcance de Edge](https://github.com/FAJIFBEFJHA/lab-software-telecomunicaciones/issues/4).

[Instalación](#requisitos-e-instalación) · [Configuración](#configuración-local-y-ejecución) · [Ventanas](#procesamiento-local) · [Control](#configuración-remota) · [Demostración y evidencia](#campaña-independiente) · [Pruebas](#pruebas) · [Defensa](#mapa-para-la-defensa) · [Integración pendiente](#issue-4-e-integración-pendiente)

## Requisitos e instalación

Usar el SDK .NET 10 LTS con el runtime ASP.NET Core. Restaurar los paquetes NuGet de Microsoft.Data.Sqlite y xUnit. Los comandos parten de `edge/`.

```powershell
dotnet --info
dotnet restore .\Edge.Tests\Edge.Tests.csproj
dotnet build .\Edge.Tests\Edge.Tests.csproj -c Release --no-restore
```

Si los paquetes ya están en caché y el entorno no puede consultar la auditoría en NuGet, el build local se puede reproducir con `dotnet build .\Edge.Tests\Edge.Tests.csproj -c Release -p:NuGetAudit=false`.

## Configuración local y ejecución

`Edge.Api/appsettings.json` contiene los valores públicos. Entregar las credenciales al proceso mediante variables de entorno u otro proveedor privado. Para desarrollo, aprovisionar una identidad de prueba, por ejemplo `virtual-01`, con un token nuevo de 32 bytes aleatorios codificados como 64 caracteres hexadecimales en minúscula. Usar el mismo token en el productor de prueba. El servicio exige al menos una identidad y rechaza tokens repetidos entre nodos.

| Configuración | Valor inicial | Función |
| --- | --- | --- |
| `Edge__Nodes__<node_id>` | Sin valores | Token privado por nodo. La identidad usa 1 a 64 letras ASCII, dígitos, guiones o guiones bajos. |
| `Edge__DatabasePath` | `.runtime/edge.sqlite` | Archivo SQLite. Las rutas relativas se resuelven desde la raíz de contenido del servicio. |
| `Edge__Capacity` | `10000` | Máximo de filas conservadas en SQLite. |
| `Edge__WriteTimeoutSeconds` | `3` | Espera por bloqueos y comandos de SQLite, en segundos. |
| `Urls` | `http://127.0.0.1:5080` | Escucha HTTP de prueba en loopback. |
| `Edge__Delivery__Enabled` | `false` | Habilita el reenvío. La recuperación de filas interrumpidas también se hace al arrancar con el reenvío desactivado. |
| `Edge__Delivery__BackendUrl` | Vacío | Origen compartido por entrega y control. Usar HTTPS o HTTP en loopback, sin ruta adicional, credenciales, parámetros ni fragmentos. |
| `Edge__Delivery__TimeoutMilliseconds` | `5000` | Plazo de cada solicitud al backend, incluido el cuerpo de respuesta. |
| `Edge__Delivery__PollMilliseconds` | `500` | Intervalo de consulta cuando no hay muestras listas o el worker necesita recuperarse de un error inesperado. |
| `Edge__Delivery__Mode` | `Individual` | `Individual` o `Batch`. Reiniciar Edge para cambiar de modo. |
| `Edge__Delivery__BatchSize` | `10` | Cantidad máxima de muestras por lote, de 1 a 10. |
| `Edge__Delivery__BatchWaitMilliseconds` | `2000` | Umbral de espera de una muestra elegible para enviar un lote incompleto. Admite 0. |
| `Edge__Delivery__MaxJitterMilliseconds` | `250` | Máximo jitter adicional por reintento, entre 0 y 60 000 ms. Cero lo desactiva. |
| `Edge__Processing__WindowSeconds` | `10` | Duración entera positiva de cada ventana en segundos. |
| `Edge__Processing__ThresholdPercent` | `75` | Umbral inclusivo, entero entre 0 y 100. |
| `Edge__Processing__PollMilliseconds` | `500` | Espera entre rondas de procesamiento cuando se agota el trabajo inmediato. |
| `Edge__ConfigurationSync__Enabled` | Según el origen | Se activa al configurar el origen, incluso con la entrega desactivada. Usar `false` para hacer pruebas sin consultas de control. |
| `Edge__ConfigurationSync__PollMilliseconds` | `2000` | Espera entre consultas de un nodo después de completar la anterior. Cada nodo tiene su propio ciclo. |

En PowerShell, con `$edgeLocalToken` cargado desde una fuente privada:

```powershell
Set-Item -LiteralPath 'Env:Edge__Nodes__virtual-01' -Value $edgeLocalToken
dotnet run --project .\Edge.Api\Edge.Api.csproj -c Release --no-build
```

Edge lee el mapa al arrancar. Para rotar un token, aprovisionar el valor nuevo en el backend, el productor y el mapa privado de Edge. Reiniciar Edge para aplicar cambios o revocaciones. Las filas conservadas se identifican por nodo y secuencia. Los intentos nuevos usan el mapa cargado al arrancar.

Usar un directorio de datos persistente y privado con permiso de escritura. Conservar SQLite y sus archivos WAL/SHM asociados según el procedimiento de SQLite. **Ejecutar una sola instancia de Edge por archivo SQLite.** La recuperación devuelve a la cola todos los envíos interrumpidos de esa instancia.

### Ejecución integrada

Registrar los nodos en el backend de Lab 3 y aprovisionar el mismo Bearer en el productor, en Edge y en el backend. Cargar la ruta de una base persistente y exponer Edge por HTTPS para productores remotos. Los productores envían POST a `/api/v1/telemetry` y consultan GET en `/api/v1/device/config` sobre el origen de Edge.

```powershell
$env:Edge__DatabasePath = 'D:\datos-privados\edge.sqlite'
$env:Edge__Delivery__BackendUrl = 'https://backend.ejemplo.invalid'
$env:Edge__Delivery__Enabled = 'true'
$env:Edge__ConfigurationSync__Enabled = 'true'
$env:Edge__Delivery__Mode = 'Individual'
dotnet run --project .\Edge.Api\Edge.Api.csproj -c Release --no-build
```

Usar el origen real y los [ajustes TLS de Kestrel](#https-con-certificados-confiables) antes del arranque. Elegir `Batch` cuando el backend sirva el acuse por entrada acordado en el Issue #1. El Twin se conecta al backend para lectura y control.

### Prueba manual de recepción y entrega

Después de compilar, iniciar el simulador en una terminal desde `edge/`. Los argumentos son el puerto de loopback y el código de respuesta del fixture. El simulador atiende ambos endpoints con HTTP, y genera los acuses a partir de las identidades y secuencias recibidas.

```powershell
dotnet run --project .\Edge.Tests\Edge.Tests.csproj -c Release --no-build -- 5090 201
```

En una segunda terminal desde `edge/`, con `$edgeLocalToken` cargado desde una fuente privada de pruebas, iniciar Edge con una base separada para la demostración.

```powershell
Set-Item -LiteralPath 'Env:Edge__Nodes__virtual-01' -Value $edgeLocalToken
$env:Edge__DatabasePath = '.runtime/demo-entrega.sqlite'
$env:Edge__Delivery__Enabled = 'true'
$env:Edge__Delivery__BackendUrl = 'http://127.0.0.1:5090'
$env:Edge__Delivery__Mode = 'Individual'
$env:Edge__ConfigurationSync__Enabled = 'false'
dotnet run --project .\Edge.Api\Edge.Api.csproj -c Release --no-build
```

Desde otra terminal, usar el mismo token de pruebas y la solicitud de ejemplo de la sección siguiente. Para probar lotes, reiniciar Edge con `Batch` y enviar secuencias nuevas. Para observar recuperación, ejecutar el simulador con `5090 503`, enviar secuencias nuevas y luego reiniciar solo el simulador con `5090 200`. Este modo del simulador devuelve acuses programados. Usar la [campaña](#campaña-independiente) para verificar deduplicación, caída real y control.

## Solicitud y respuesta

Desde el cliente de prueba con el mismo token aprovisionado, enviar `POST /api/v1/telemetry` con `Content-Type: application/json` y `Authorization: Bearer <token del nodo>`.

```powershell
$edgeSample = @'
{"node_id":"virtual-01","seq":1,"timestamp":null,"value":1,"rssi":null,"extensions":{"pir_simulated":true,"pir_source":"virtual","config_version":0,"interval_ms":5000}}
'@
Invoke-WebRequest -UseBasicParsing -Method Post -Uri 'http://127.0.0.1:5080/api/v1/telemetry' -ContentType 'application/json' -Headers @{ Authorization = "Bearer $edgeLocalToken" } -Body $edgeSample
```

Para una clave nueva, el servidor responde **201** después del commit. Si repites un mensaje equivalente en la misma base, responde **200** y conserva la primera fila. Ambos devuelven este cuerpo:

```json
{"ok":true,"data":{"node_id":"virtual-01","seq":1,"state":"queued"},"meta":{"api_version":"v1"}}
```

Cambiar el valor de una muestra con la misma identidad y secuencia devuelve **409**:

```json
{"ok":false,"error":{"code":"sequence_conflict","message":"La secuencia ya existe con otro contenido.","details":{}},"meta":{"api_version":"v1"}}
```

| Estado | Causa |
| --- | --- |
| 400 | JSON malformado, UTF-8 inválido o profundidad de análisis excesiva. |
| 401 | Bearer ausente, con formato inválido o desconocido. |
| 403 | Identidad autenticada distinta de la del mensaje o HTTP desde fuera de loopback. |
| 409 | Contenido distinto para la misma clave. |
| 415 | Tipo de contenido distinto de JSON o charset explícito distinto de UTF-8. |
| 422 | Contrato v1 inválido o cuerpo mayor de 16 384 bytes. |
| 500 | Escritura SQLite rechazada por un error interno. |
| 503 | Cola llena, bloqueo agotado o almacenamiento sin espacio. |

## HTTPS con certificados confiables

Para las placas y el tráfico de red con credenciales, configurar un endpoint HTTPS en Kestrel. Aprovisionar un certificado de servidor con cadena confiable para el cliente. Incluir en el SAN el nombre DNS o la IP que usarán los productores y configurar en cada ESP32 la CA que corresponda. Conservar la validación de nombre y cadena en los clientes.

Ejemplo con un PFX privado y contraseña suministrada al proceso desde una fuente privada:

```powershell
$env:Kestrel__Endpoints__Telemetry__Url = 'https://0.0.0.0:5443'
$env:Kestrel__Endpoints__Telemetry__Certificate__Path = 'C:\certificados\edge.pfx'
$env:Kestrel__Endpoints__Telemetry__Certificate__Password = $edgeCertificatePassword
dotnet run --project .\Edge.Api\Edge.Api.csproj -c Release --no-build
```

`0.0.0.0` es la dirección de escucha. Los clientes usan el nombre o la IP del certificado. Los endpoints de Kestrel reemplazan `Urls`. Si se configura también HTTP, limitar su escucha a loopback. [Configuración de endpoints HTTPS de Kestrel](https://learn.microsoft.com/en-us/aspnet/core/fundamentals/servers/kestrel/endpoints?view=aspnetcore-10.0).

## Persistencia y comparación

- La autenticación resuelve el nodo a partir del token antes de analizar el JSON. El `node_id` del cuerpo se contrasta con esa identidad. `NodeCredentials` mantiene en memoria los digests SHA-256 para autenticar y el token privado por nodo para el Bearer de reenvío. Edge deja las credenciales fuera de SQLite, del JSON reenviado y de los logs.
- SQLite usa WAL y configura `synchronous=FULL` en cada conexión de escritura. Una puerta asíncrona y transacciones inmediatas coordinan ingesta, entrega, procesamiento y configuración. La clave primaria `(node_id, seq)` conserva la unicidad. Un índice parcial ayuda a elegir pendientes por identidad y fecha de reintento. La migración conserva las filas existentes. [Transacciones SQLite en .NET](https://learn.microsoft.com/en-us/dotnet/standard/data/sqlite/transactions) · [Bloqueos y tiempos de espera](https://learn.microsoft.com/en-us/dotnet/standard/data/sqlite/database-errors).
- El JSON original se guarda como texto, con su orden, espacios y escapes. Para comparar se usan `timestamp`, `value`, `rssi` y `extensions` normalizados. Las claves de objetos se ordenan y las listas preservan el orden. `extensions` omitido equivale a `{}`. Los enteros conservan su precisión y `value` admite 0/1 con sintaxis entera o decimal. El límite de 4096 bytes de `extensions` reproduce la serialización PHP con escapes.
- Los campos de configuración reportada se conservan dentro de `extensions` del original. La cola inicia `attempt_count` en cero y `next_retry_at` en el instante de recepción. Los tiempos internos son Unix en milisegundos.
- La capacidad cuenta todas las filas conservadas, incluidas `Delivered` y `Failed`. Al agotarse, Edge rechaza claves nuevas con 503 y sigue reconociendo duplicados y conflictos de las filas existentes. La retención es indefinida. Aumentar la capacidad permite aceptar nuevas claves a costa del espacio en disco.

## Procesamiento local

- Cada nodo tiene ventanas fijas alineadas al epoch UTC. Cada intervalo incluye su inicio y excluye su fin, por ejemplo `[12:00:00, 12:00:10)`. La asignación se hace con `received_at` de SQLite, el instante de aceptación en Edge. Si el reloj vuelve a una ventana anterior, los nuevos originales pueden incrementar ese agregado.
- Cada fila de `processing_windows` guarda total, activas (valor 1), proporción y resultado del umbral. La comparación inclusiva usa enteros, `100 × activas ≥ umbral × total`. Los resultados de una ventana en curso se actualizan con cada ronda. Solo existen filas para intervalos con muestras.
- Al arrancar, la migración marca las filas históricas como pendientes de procesamiento. El worker lee hasta 100 originales por transacción y actualiza el agregado y el indicador `processed` en la misma escritura. Un fallo revierte ambos cambios. El reinicio retoma filas sin marcar y conserva las ya contabilizadas. La entrega puede estar pendiente, en curso, confirmada o fallida.
- Al cambiar duración o umbral, reiniciar Edge. Las muestras aún sin procesar usan los nuevos parámetros. Las ventanas existentes conservan duración y umbral. Pueden aparecer intervalos superpuestos que contienen muestras distintas. Volver a los mismos parámetros permite continuar su agregado si coincide el nodo y el intervalo.

Consultar todas las ventanas con una conexión SQLite de solo lectura. El comando emite CSV y funciona mientras Edge sigue recibiendo.

```powershell
dotnet .\Edge.Api\bin\Release\net10.0\Edge.Api.dll --show-windows .\Edge.Api\.runtime\edge.sqlite
```

Usar la ruta efectiva de la base si se configuró otra. Los agregados quedan en SQLite y en esta salida local.

## Configuración remota

Edge consulta GET `/api/v1/device/config` al backend por nodo. Comparte transporte, Bearer y timeout con la entrega. La sincronización acepta HTTP 200 con `ok: true`, identidad igual a la del Bearer, `meta.api_version: "v1"`, versión entera entre 0 y 9 007 199 254 740 991 e intervalo entero de 1000 a 60 000 ms. Una versión superior actualiza `node_configurations`. Una versión igual con el mismo intervalo confirma vigencia. Una versión anterior, un intervalo distinto para la misma versión o cualquier fallo conserva la última fila válida.

El productor hace GET en la misma ruta de Edge, con el mismo Bearer. Edge identifica el nodo por credencial e ignora parámetros de identidad. Lee SQLite sin esperar al backend. Devuelve 401 si la credencial es inválida y 503 si aún no existe una fila válida. Incluye `meta.cached: true` mientras no se haya confirmado vigencia en el proceso actual o después de que falle el último sondeo. Hasta detectar el fallo en el próximo sondeo, la última respuesta válida sigue marcada como vigente.

```powershell
Invoke-RestMethod -Uri 'http://127.0.0.1:5080/api/v1/device/config' -Headers @{ Authorization = "Bearer $edgeLocalToken" }
```

Ejemplo con caché persistida durante una desconexión.

```json
{"ok":true,"data":{"node_id":"virtual-01","version":1,"interval_ms":1500},"meta":{"api_version":"v1","cached":true}}
```

El productor aplica y reporta su configuración efectiva en el siguiente original nuevo mediante `extensions.config_version` y `extensions.interval_ms`. El backend deriva el estado reportado de la telemetría. Edge sirve la configuración deseada y reenvía cada original completo.

## Ciclo de entrega

| Transición | Escritura en SQLite |
| --- | --- |
| Recepción → `Pending` | Guarda el original y su fecha. Inicializa `attempt_count` a 0 y `next_retry_at` a la fecha de recepción. |
| `Pending` → `Sending` | Selecciona filas elegibles por `next_retry_at`, incrementa `attempt_count` por muestra y confirma la transacción antes del POST. |
| `Sending` → `Delivered` | Guarda `delivered_at` y limpia `last_error` tras validar el acuse definitivo. |
| `Sending` → `Pending` | Programa `next_retry_at` y guarda un código de diagnóstico para el fallo transitorio. |
| `Sending` → `Failed` | Conserva el original y un código de diagnóstico por un fallo permanente. Estas filas quedan fuera de los reintentos automáticos. |
| `Sending` → `Pending` por interrupción | Al arrancar, o tras una cancelación o un fallo inesperado del worker, conserva el contador y registra `interrupted`. El mensaje vuelve a ser elegible. |

El worker hace una solicitud a la vez y rota entre identidades con muestras listas. Dentro de cada identidad elige por fecha de elegibilidad, recepción y secuencia. Durante el intercambio HTTP, la ingesta mantiene acceso a SQLite. Un backend que deja de responder puede ocupar el worker hasta el timeout y los demás nodos vuelven a competir en el turno siguiente. Si Edge pierde un acuse o se detiene antes de guardarlo, el backend puede recibir de nuevo el mismo original. La idempotencia depende de la clave `(node_id, seq)` y del 200 ante un duplicado idéntico persistido.

### Modos y acuses

| Modo | Solicitud | Criterio de entrega |
| --- | --- | --- |
| Individual | `POST /api/v1/telemetry` con el JSON original. | HTTP 200 o 201, `ok: true`, `meta.api_version: "v1"` y `data.node_id` y `data.seq` iguales a lo enviado. |
| Lote | `POST /api/v1/telemetry/batch` con `{"messages":[...]}`. Inserta los originales de una sola identidad directamente en el arreglo. | HTTP 200, la envoltura v1 exitosa y `data.node_id` correspondiente. Cada resultado de `data.results` se valida por índice desde 0, secuencia y estado. Solo 200 o 201 por entrada acreditan entrega. |

Edge usa el Bearer del nodo y la validación TLS normal de .NET. Las solicitudes HTTP de prueba conectan directamente a loopback. Las redirecciones quedan deshabilitadas. Cada muestra se limita a 16 384 bytes al ingresar y el cuerpo del lote a 256 KiB. El máximo de 10 muestras de tamaño válido cabe dentro de ese límite aun con la envoltura. El worker envía cuando hay suficientes muestras elegibles del nodo o cuando la más antigua alcanza la espera configurada desde `next_retry_at`. Al detectar un lote incompleto, adelanta el siguiente sondeo si vence ese plazo antes del próximo polling. La detección inicial depende del polling y de la disponibilidad del único worker.

En un lote se persisten juntos los resultados válidos. Las entradas ausentes, con un estado desconocido o con índice o secuencia incorrectos o ambiguos, vuelven a la cola. Un índice repetido impide confirmar esa posición y una secuencia repetida impide confirmar las entradas que la reclaman. Se aceptan acuses de hasta 64 KiB.

### Reintentos y diagnóstico

| Resultado | Tratamiento |
| --- | --- |
| Timeout, error de conexión, HTTP 408, 429 o 5xx | Reintento con el original. |
| Acuse sin confirmación válida u otro 2xx global fuera del contrato | Reintento de las muestras afectadas. |
| HTTP 400, 401, 403, 409 o 422, otros 4xx y redirecciones 3xx | Fallo permanente con el estado HTTP en `last_error`. Otros estados finales 1xx o fuera del rango esperado también quedan como fallos permanentes. |
| Resultado válido de lote 409 o 422 | Fallo permanente solo de esa entrada. |
| Resultado válido de lote 500 o 503 | Reintento solo de esa entrada. |
| Identidad sin credencial de salida | Fallo permanente con `missing_node_credentials`. |

El backoff base por muestra es 1, 2, 4, 8, 16, 32 y 60 segundos. Desde el séptimo intento la base permanece en 60 segundos. A cada espera se suma jitter aleatorio entre 0 y el máximo configurado. Un `Retry-After` válido de una respuesta, en segundos o fecha HTTP, fija un límite inferior para sus reintentos. Los valores inválidos o vencidos no alargan la espera. El contador persiste tras reinicios y no hay tope de intentos. `last_error` contiene códigos generados por Edge, sin copiar encabezados, cuerpos ni mensajes de excepción remotos.

### Observabilidad

Los logs correlacionan identidad, secuencia, número de intento, confirmación, fallo y fecha del siguiente reintento. Por solicitud registran el modo, la cantidad de muestras y los bytes UTF-8 del cuerpo HTTP preparado. Esa métrica incluye la envoltura en modo lote y se registra para solicitudes intentadas, incluso si la conexión falla antes de transmitir el cuerpo. Excluye encabezados, respuestas, TLS y demás bytes de red. La latencia registrada al confirmar va desde `received_at` hasta `delivered_at` con el reloj UTC de Edge. Incluye la espera en cola y los reintentos.

## Campaña independiente

Desde `edge/`, después de compilar en Release, ejecutar el script con un directorio nuevo. En sistemas con .NET 10, el comando equivalente es `dotnet Edge.Tests/bin/Release/net10.0/Edge.Tests.dll --campaign Edge.Api/bin/Release/net10.0/Edge.Api.dll .runtime/experimento-01`.

```powershell
.\experiments\run.cmd .runtime\experimento-01
Import-Csv .runtime\experimento-01\summary.csv | Format-Table scenario, accepted_unique, delivered_unique, received_telemetry_requests, received_request_body_bytes
Import-Csv .runtime\experimento-01\snapshots.csv | Format-Table
Import-Csv .runtime\experimento-01\events.csv | Format-Table
Get-Content .runtime\experimento-01\outage-windows.csv
```

Para la defensa, mostrar primero la fila `offline` y la ventana del corte, luego la fila `final` del mismo escenario. Mostrar `before_kill` y `after_kill` para comprobar que la fila quedó en `Sending` entre procesos. Finalmente, comparar acuses y cuerpos de los dos modos y seguir `order_accepted`, `simulated_pending_observed`, `producer_applied` y `simulated_report_observed` en el caso de control.

La campaña arranca un proceso Edge por caso, con bases aisladas, Kestrel simulado en loopback y credenciales aleatorias solo en memoria o en el entorno del proceso. En el corte, detiene el backend y espera a que las cuatro muestras se procesen y se observe al menos un fallo de conexión. En el caso abrupto, el backend lee el cuerpo y espera antes de registrar un efecto. En ese punto se termina el proceso Edge con `Process.Kill` y se reinicia sobre la misma base. En la pérdida de acuse, el receptor registra los cinco originales antes de abortar la primera conexión y devuelve 200 por entrada repetida en el segundo lote.

### Parámetros y método de medición

- Los modos comparados reciben los mismos 24 originales, 12 por nodo, en el mismo orden y con un objetivo de 100 ms por muestra intercalada (200 ms por nodo). `comparison-input.jsonl` conserva la carga. Los dos SHA-256 coinciden. Se usó un lote máximo de 5, espera de 1000 ms para vaciado parcial, sondeo de entrega de 50 ms, timeout HTTP de 5000 ms, jitter cero y plazo de 20 s para cada condición de la campaña. Las consultas Edge → backend de control se habilitaron solo para el escenario de control.
- Las solicitudes y bytes de telemetría se cuentan cuando el simulador termina de leer el cuerpo HTTP de aplicación. Incluyen las envolturas y los cuerpos de acuses perdidos o envíos interrumpidos que alcanzaron el receptor. Los cuerpos preparados cuya conexión falló antes de llegar tienen cero bytes observados. Las consultas GET de configuración se cuentan aparte y tienen cuerpo de solicitud vacío. Esta medición excluye cabeceras, respuestas, tráfico de control del operador, TCP y TLS.
- Para latencia local, el controlador de la campaña mide con un reloj monotónico común desde antes del POST hasta el 201 de Edge. Para confirmación simulada mide desde el mismo origen hasta que el receptor fija el resultado del primer acuse definitivo que genera, incluido el reintento ante pérdida del acuse. `samples.csv` también registra el primer efecto en el receptor y los tiempos UTC de recepción y confirmación guardados por Edge. `snapshots.csv` cuenta estados e intentos por muestra, mientras `requests.csv` cuenta solicitudes leídas en el receptor, una por lote.
- La recuperación se calcula sobre los originales aceptados durante el corte, o sobre el conjunto expuesto al fallo en los escenarios de reinicio y acuse perdido. Un duplicado recibido significa una repetición reconocida con 200. Un efecto duplicado sería una segunda inserción para la misma clave. El fixture conserva sus efectos en memoria.
- En control, el simulador acepta por HTTP un cambio de 5000 a 1500 ms, Edge sondea cada 2 s y el productor simulado consulta Edge cada 250 ms. El productor espera un intervalo nuevo para enviar su reporte, y un observador por HTTP consulta el estado simulado cada 250 ms. El cronómetro parte de la aceptación de la orden.

### Resultados

La evidencia publicada bajo `experiments/results/` contiene las métricas, las muestras, las solicitudes, los estados de SQLite y los eventos de una ejecución. Los logs completos y bases de las reproducciones quedan en `.runtime/`.

| Escenario | Aceptadas / entregadas únicas | Pendientes / fallidas al final | Solicitudes de telemetría | Bytes de cuerpo recibidos | Duplicados recibidos / efectos duplicados |
| --- | ---: | ---: | ---: | ---: | ---: |
| Individual | 24 / 24 | 0 / 0 | 24 | 4038 | 0 / 0 |
| Lotes | 24 / 24 | 0 / 0 | 6 | 4146 | 0 / 0 |
| Corte y restitución | 4 / 4 | 0 / 0 | 4 | 672 | 0 / 0 |
| Interrupción abrupta | 1 / 1 | 0 / 0 | 2 | 336 | 0 / 0 |
| Acuse perdido en lote | 5 / 5 | 0 / 0 | 2 | 1718 | 5 / 0 |
| Control simulado | 2 / 2 | 0 / 0 | 2 | 336 | 0 / 0 |

Los lotes redujeron las solicitudes un **75 %** y aumentaron los bytes de cuerpo un **2,67 %** (108 bytes por las envolturas y separadores). Se recuperó el **100 %** en los tres escenarios con fallo. El corte produjo una ventana con cuatro muestras, dos activas y proporción 0,5. El caso de control también registró consultas GET al backend, detalladas en `requests.csv`.

| Escenario | Latencia local media / máxima (ms) | Confirmación simulada media / máxima (ms) |
| --- | ---: | ---: |
| Individual | 7,640 / 40,226 | 46,238 / 127,962 |
| Lotes | 7,303 / 34,162 | 538,608 / 1019,823 |
| Corte y restitución | 16,281 / 36,208 | 2743,475 / 3161,715 |
| Interrupción abrupta | 36,719 / 36,719 | 343,370 / 343,370 |
| Acuse perdido en lote | 12,412 / 34,012 | 1150,664 / 1188,970 |
| Control simulado | 20,685 / 33,277 | 49,791 / 50,476 |

En el corte se observaron tres pendientes, una en envío, cero efectos y cero bytes de cuerpo en el receptor antes de restablecer el backend. La campaña recuperó las cuatro muestras. En la interrupción abrupta el receptor había leído el cuerpo y seguía esperando cuando Edge terminó con código `-1`. El proceso nuevo confirmó la muestra en el segundo intento. En control, el primer GET de Edge que encontró la versión nueva llegó a los **1608,670 ms**, el productor simulado la observó a los **1849,219 ms** y el observador vio versión e intervalo reportados a los **3612,295 ms** de la orden.

Una ejecución de preparación agotó el plazo al exigir que toda la cola quedara simultáneamente en `Pending` durante el corte. El worker seguía reclamando muestras mientras fallaban las conexiones. La condición de la campaña se ajustó para comprobar procesamiento, ausencia de confirmaciones y al menos un error de conexión, y guardar los estados observados. Dos ejecuciones posteriores completaron los seis escenarios.

## Pruebas

La suite inicia Kestrel en puertos efímeros de loopback y usa una base SQLite real aislada por caso. `SimulatedTelemetryBackend.StartAsync` recibe una función por solicitud para devolver estados y acuses, bloquear una respuesta o cerrar la conexión. Los casos de entrega fijan el jitter a cero donde necesitan verificar un plazo exacto, y avanzan un reloj controlado para los reintentos y la formación de lotes.

```powershell
dotnet test .\Edge.Tests\Edge.Tests.csproj -c Release --no-build --no-restore --filter FullyQualifiedName~TelemetryDeliveryTests
```

Para ejecutar la suite completa, incluir PHP CLI de 64 bits. La prueba de comparación ejecuta `TelemetryService::validate` de Lab 2 en modo de lectura y funciona sin MariaDB. xUnit omite ese caso si falta la variable.

```powershell
$env:EDGE_PHP_EXECUTABLE = 'C:\xampp\php\php.exe'
dotnet test .\Edge.Tests\Edge.Tests.csproj -c Release --no-build --no-restore
```

Resultado local con .NET SDK 10.0.401 y PHP CLI 8.2.12 x64 en Windows. La base tenía **92 pruebas aprobadas**. La Fase 3 pasó con **100**, y la Fase 4 y la verificación final con **120**. La prueba de paridad contrastó 34 casos con PHP. El build Release tuvo **0 advertencias y 0 errores** al utilizar los paquetes locales con `-p:NuGetAudit=false`. La consulta a NuGet para la auditoría de vulnerabilidades devolvió NU1900 en este entorno.

## Mapa para la defensa

| Archivo | Clase o función | Qué explicar |
| --- | --- | --- |
| `Edge.Api/Program.cs` | `Program.Build`, `Main` | Dependencias, cliente HTTP común, workers, Kestrel y comando de consulta local. |
| `Edge.Api/Configuration/EdgeSettings.cs` | `EdgeSettings.Load` y ajustes por worker | SQLite, origen del backend, entrega, ventanas y control. |
| `Edge.Api/Controllers/TelemetryController.cs` | `TelemetryController.Receive` | Autenticación, límite HTTP, validación y acuses. |
| `Edge.Api/Services/NodeCredentials.cs` | `AuthenticateRequest`, `GetToken`, `IsTransportAllowed` | Resolución de identidad, Bearer de salida y límite HTTP. |
| `Edge.Api/Services/TelemetryValidator.cs` | `TelemetryValidator.Validate` | Campos, tipos numéricos y límites JSON v1. |
| `Edge.Api/Services/ExtensionJson.cs` | `ExtensionJson.TryNormalize` | Tamaño y comparación de objetos, listas y números. |
| `Edge.Api/Models/TelemetryMessage.cs` y `TelemetryResponses.cs` | `TelemetryMessage`, `TelemetryContent`, `TelemetrySuccess`, `TelemetryFailure` | Original, comparación y respuesta v1. |
| `Edge.Api/Models/TelemetryDelivery.cs` | `DeliveryAttempt`, `DeliveryResult`, `DeliveryUpdate` | Datos del intento, resultado validado y siguiente fecha de reintento. |
| `Edge.Api/Storage/SqliteTelemetryStore.cs` | `Initialize`, `AcceptAsync`, `WriteAsync` | WAL, deduplicación, capacidad y transacciones de escritura compartidas. |
| `Edge.Api/Storage/SqliteTelemetryStore.cs` | `ClaimAsync`, `CompleteAsync`, `RecoverSendingAsync` | Selección y registro de intentos, resultados y recuperación. |
| `Edge.Api/Services/TelemetryDeliveryWorker.cs` | `ExecuteAsync`, `DeliverAsync`, `LogResults` | Turnos por nodo, reintentos, cancelación y métricas por muestra. |
| `Edge.Api/Services/BackendTelemetryClient.cs` | `CreateHandler`, `SendAsync`, `ReadBatchResults` | Transporte, timeout, conservación de originales y validación de acuses. |
| `Services/ProcessingWorker.cs` y `WindowProcessor.cs` | `ExecuteAsync`, `GetBounds` | Procesamiento independiente, lotes de escritura y límites de las ventanas. |
| `Storage/SqliteTelemetryStore.Processing.cs` y `WindowReport.cs` | `ProcessAsync`, `Print` | Contabilización transaccional y CSV local. |
| `Services/BackendConfigurationClient.cs`, `BackendResponse.cs` y `ConfigurationSyncWorker.cs` | `FetchAsync`, `ReadJsonAsync`, `PollAsync` | Validación v1, límites del cuerpo, sondeo independiente por nodo. |
| `Storage/SqliteTelemetryStore.Configuration.cs`, `Controllers/DeviceConfigurationController.cs` y `Models/NodeConfiguration.cs` | `SaveConfigurationAsync`, `ReadConfiguration`, `Get` | Versionado monotónico, última fila válida y GET por identidad. |
| `Edge.Tests/` | `EdgeTestHost`, `SimulatedTelemetryBackend`, `Telemetry*Tests`, `DeviceConfigurationTests` | Pruebas con Kestrel y SQLite, y comparación con PHP. |
| `Edge.Tests/Experiments/` y `experiments/run.cmd` | `EdgeCampaign`, `CampaignEdgeProcess`, `CampaignReceiver` | Campaña, fallo real del proceso, receptor programable y evidencia. |

## Issue #4 e integración pendiente

Edge implementa la cola con acuse durable, la recuperación tras desconexión y reinicio, el reenvío intacto con idempotencia comprobada en el receptor simulado y errores diagnosticables, las ventanas independientes de entrega, la caché durable por nodo, la entrega individual y por lotes con acuse parcial, las pruebas autónomas y la evidencia cuantitativa. El mapa anterior ubica las funciones para la defensa. [Issue #4](https://github.com/FAJIFBEFJHA/lab-software-telecomunicaciones/issues/4).

En el árbol revisado, PHP histórico ya contiene el POST individual. El PUT histórico de configuración por ID usa otro contrato. La integración requiere el backend de Lab 3 con GET de configuración por Bearer, POST por lotes y endpoints del Twin para estado deseado y reportado. Debe comprobarse la unicidad definitiva en MariaDB tras pérdida de acuse y reinicio, y la aplicación del intervalo en firmware y nodos virtuales con convergencia en el Digital Twin. La campaña acredita escenarios de Edge y del receptor simulado, y la ejecución integral T01–T07 queda pendiente. Tampoco se midieron bytes totales de red ni latencias físicas.
