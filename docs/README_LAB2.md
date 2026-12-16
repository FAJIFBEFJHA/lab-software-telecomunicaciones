# Archivo histórico — Software de Telecomunicaciones, Laboratorio 2

> **Alcance histórico.** Este es el README anterior conservado para trazabilidad. No describe el despliegue del Laboratorio 3. Para el sistema vigente, consultar el [README principal](../README.md). Los comandos de este documento se refieren al entorno del Lab 2 y se ejecutaban desde la raíz del repositorio.

Este repositorio independiente contiene en su raíz el antiguo directorio `lab2/` de `lab1-iot-node`, extraído con `git subtree split`. Los comandos siguientes se ejecutan desde esta raíz. El repositorio de Laboratorio 1 es independiente.

**Estado histórico documentado (25 de octubre de 2026):** C1/C2, D1 y D2 MQTT/TLS integrados; tres ESP32 operaron simultáneamente durante P15. [P15_RESULTADOS.md](P15_RESULTADOS.md) describe 336 registros y campañas separadas de latencia interna; la verificación retrospectiva T05 contrastó esas 336 claves. La campaña de carga HTTP local (LOAD) documentó 400 solicitudes medidas, sin acreditar la capacidad máxima ni el rendimiento extremo a extremo. [P14_RESULTADOS.md](P14_RESULTADOS.md) conserva las limitaciones de P14-A y el estado **INCOMPLETO** de P14-B/C. T06–T08 fueron antecedentes de planificación, no requisitos oficiales. Estos hechos históricos no certifican que los servicios estén activos hoy ni reemplazan las fuentes originales de la laptop.

## E1: ESP32 #2 por HTTPS

Firmware separado con PIR explícitamente simulado, RSSI Wi-Fi real, secuencia y
mensaje pendiente en NVS, y reintentos idempotentes. Conserva el contrato HTTP.
Consulte [FIRMWARE_E1_HTTP.md](FIRMWARE_E1_HTTP.md) para certificados,
proxy TLS Apache hacia PHP de loopback, configuración privada, compilación y
pruebas. El firmware E1 se integró por HTTPS en la red de demostración; la incidencia previa con la red Claro no quedó resuelta. No enviar tokens por HTTP en LAN ni desactivar validación TLS.

## Entorno documentado

El entorno Windows utiliza XAMPP en `C:\xampp`, PHP CLI, MariaDB y Mosquitto. El estado de Apache, MariaDB y los brokers depende de cada sesión; esta migración no inició servicios ni consultó la base de datos. D1 usa una instancia aislada en loopback, puerto 1884; D2 usa MQTT/TLS por LAN, puerto 8883.

## Estructura

```text
public/     Entrada HTTP
src/        Backend PHP
config/     Ejemplos y configuración local privada
sql/        Esquema y comprobación PDO
scripts/    Operación, provisión y herramientas de evidencia
tests/      Pruebas del backend y herramientas
firmware/   Firmware de los ESP32
docs/       Documentación y resultados
README.md
.gitignore
```

La aplicación y las pruebas resuelven sus archivos desde esta estructura; los tópicos MQTT y la base de datos conservan el nombre `lab2`. El nombre del repositorio pasó a `lab-software-telecomunicaciones` para permitir trabajo futuro sin renombrar retroactivamente las identidades internas del Laboratorio 2.

**Orientación:** [MAPA_DEL_PROYECTO.md](MAPA_DEL_PROYECTO.md) relaciona código, herramientas de pruebas, ubicaciones previstas de evidencias y diferencias entre la PC y la laptop. Las carpetas `logs/` y `.runtime/` se generan localmente y pueden no existir en un clon de GitHub.

## Inicio básico

1. Comprobar PHP con `C:\xampp\php\php.exe -v` y las extensiones con `C:\xampp\php\php.exe -m`.
2. Consultar el panel `C:\xampp\xampp-control.exe` y comprobar el estado de los servicios antes de operar.
3. Para C1, utilizar el servidor y la ruta POST indicados al final de este documento. No existe una página web de inicio.
4. Para MQTT, seguir [MQTT_D1.md](MQTT_D1.md) o los scripts de D2 según el transporte que se vaya a verificar.

## Configuración privada y Git

Guardar la configuración real únicamente en `config/` o en archivos `.env` locales, excluidos de Git. No escribir contraseñas, tokens ni credenciales en código, SQL, firmware o documentación. La configuración local de Mosquitto también está excluida. Cualquier futuro ejemplo versionado debe contener solo marcadores ficticios y revisarse antes de añadirlo.

El `.gitignore` de este repositorio excluye los archivos locales y secretos del proyecto. No versionar credenciales, certificados privados ni evidencia experimental privada.

## Inicializar SQL y comprobar PDO

Desde la raíz del repositorio, en **CMD**, con una cuenta autorizada para crear la base:

```bat
C:\xampp\mysql\bin\mysql.exe --default-character-set=utf8mb4 -u USUARIO_ADMIN -p < sql\schema.sql
C:\xampp\mysql\bin\mysql.exe --default-character-set=utf8mb4 -u USUARIO_ADMIN -p < sql\seed.sql
```

Ejecutar el segundo comando solo si el primero termina correctamente. El esquema crea una base nueva `lab2` y falla si ya existe: no usar `--force`, borrar tablas ni repetir sobre una base existente sin revisarla. El seed inserta tres nodos sin modificar registros previos; repetirlo falla por identidad duplicada. Los tokens quedan en NULL (autenticación de los nodos deshabilitada hasta su aprovisionamiento).

Preparar una cuenta dedicada con permisos SELECT, INSERT y UPDATE sobre `lab2.*`; no utilizar la cuenta administrativa en la aplicación. Copiar `config/database.example.php` a `config/database.local.php` y completar las credenciales privadas. El ejemplo es versionable; el archivo local queda ignorado. No se crea ni se cambia ninguna cuenta automáticamente.

Comprobar conexión, consulta preparada nativa y sesión UTC, sin escrituras:

```bat
C:\xampp\php\php.exe sql\check-connection.php
```

Salida correcta: `OK`; ante configuración ausente o error, devuelve código 1 sin mostrar contraseñas ni errores del controlador. No comprueba todavía el esquema ni el seed.

`Database::connect()` proporciona PDO reutilizable con excepciones, UTF-8 y preparaciones nativas. `timestamp` del contrato se guarda como `telemetry.ts`: Unix UTC en segundos (0..253402300799, por el esquema) o NULL; `received_at` lo genera independientemente el servidor en UTC. La secuencia se limita al entero seguro JSON; los firmwares integrados conservan secuencia y mensaje pendiente tras reinicios mediante NVS. TelemetryService valida `value` numérico 0/1 para PIR; no admite booleanos ni cadenas. `rssi` acepta enteros -127..0 o NULL.

La extensión opcional documentada es `extensions`: objeto JSON de metadatos, sin cambiar identidad ni campos base; no debe contener credenciales. Se admiten claves alfanuméricas con guion/subrayado (1..64 caracteres), escalares JSON, objetos y listas anidados hasta profundidad 8, máximo 4096 bytes serializados. Sus valores no se interpretan ni ejecutan. Se rechazan campos superiores desconocidos. Omitir `extensions` equivale a `{}`; `null` y listas en su raíz son inválidos. La comparación de contenido ignora el orden de claves de objetos y conserva el orden de listas.

## C1: POST /api/v1/telemetry

Desde la raíz del repositorio, con PDO ya configurado:

```bat
C:\xampp\php\php.exe scripts\provision-tokens.php
C:\xampp\php\php.exe -d display_errors=0 -S 127.0.0.1:18082 -t public public\index.php
```

El primer comando aprovisiona los tres nodos de prueba si no tienen token; conserva tokens existentes que coincidan con la copia local. MariaDB guarda solo `sha256:` más el hash de un token aleatorio de 256 bits. Los tokens reales se guardan únicamente en `config/test-tokens.local.json`, ignorado por Git y fuera del directorio público. El script nunca los imprime. Ejecutar un solo aprovisionamiento a la vez. Para renovar explícitamente un nodo: `C:\xampp\php\php.exe scripts\provision-tokens.php esp32-01 --rotate`. Esto invalida su token anterior; no altera telemetría. Si falta la copia privada de un token existente, renovarlo explícitamente.

Con el servidor activo, en otra terminal:

```bat
C:\xampp\php\php.exe tests\c1-http.php http://127.0.0.1:18082
C:\xampp\php\php.exe tests\c1-concurrency.php
```

El cliente de pruebas lee el token privado sin mostrarlo ni incluirlo en argumentos; envía Authorization: Bearer al endpoint local. El contrato exige `node_id`, `seq` entero 0..9007199254740991, `timestamp` (nullable), `value` y `rssi` (nullable). `node_id` debe coincidir con la identidad autenticada. Cuerpo máximo: 16384 bytes. El servidor de desarrollo solo debe escuchar en loopback; para transportar tokens por una red se requiere HTTPS.

Respuestas JSON: `ok`, `data` o `error`, `meta.api_version`. Creación: 201; duplicado idéntico: 200 con el mismo registro y `received_at`; contenido diferente para la misma clave: 409. Token ausente/inválido: 401; identidad diferente: 403; JSON ilegible: 400; contrato inválido: 422; fallo interno: 500 sin detalles sensibles. Autenticación precede a la lectura del JSON. `token_hash=NULL` deshabilita la autenticación del nodo.

El Controller adapta HTTP; TelemetryService no lee cabeceras ni emite respuestas HTTP. Recibe identidad confiable desde el adaptador y aplica validación y transacción común. No pasar una identidad del payload como identidad confiable al integrar otros transportes. Los repositorios utilizan consultas preparadas. La transacción bloquea el dispositivo, intenta insertar, consulta la fila existente ante UNIQUE y compara contenido; actualización de `last_seen` e inserción se confirman juntas. Los conflictos revierten la transacción.

Las pruebas T01–T04 verifican respuestas y persistencia real; también comprueban 400, 403, tipos/límites y ausencia de inserciones rechazadas. La prueba concurrente usa cuatro procesos independientes del servicio contra MariaDB: el servidor PHP de Windows atiende HTTP en serie. Cada ejecución conserva una fila con secuencia nueva; no elimina datos ni ejecuta schema/seed. Detener el servidor con Ctrl+C al terminar.

## C2: consultas y configuración

Aprovisionar una vez el administrador independiente (desde la raíz):

```bat
C:\xampp\php\php.exe scripts\provision-admin.php
```

El token aleatorio y su hash quedan exclusivamente en `config/admin.local.json`, ignorado por Git y fuera del directorio público. No se muestran en consola. Repetir conserva el token; `--rotate` lo renueva e invalida el anterior. No usar tokens en argumentos, URLs ni logs. El administrador no se autentica como dispositivo ante POST de C1.

| Endpoint | Autorización | Resultado |
|---|---|---|
| GET `/api/v1/devices` | Administrador | Dispositivos sin hashes ni secretos |
| GET `/api/v1/devices/{id}/telemetry` | Administrador o token del propio dispositivo | Histórico del recurso |
| PUT `/api/v1/devices/{id}/config` | Administrador | Configuración persistida, **sin afirmar entrega al ESP32** |
| GET `/api/v1/events` | Administrador | Eventos existentes; lista vacía válida |

`{id}` es la clave interna positiva, no node_id. Una identidad válida sin permisos recibe 403; el administrador recibe 404 si el recurso no existe. No se revela la existencia de otros recursos a un token de dispositivo.

Listas: `limit` 1..100 (25 por defecto), `offset` 0..1000000 (0 por defecto). `meta` contiene limit, offset, count y has_more; no se calcula total. Orden estable: dispositivos por id; telemetría por campo temporal e id; eventos por ts e id. La paginación no representa una instantánea frente a modificaciones concurrentes.

Histórico: `from` y `to` son Unix UTC enteros 0..253402300799, intervalo `[from,to)`; `time_field=received_at` por defecto o `timestamp` para usar telemetry.ts. Con filtros sobre timestamp, los registros null quedan excluidos; sin límites temporales se conservan. Eventos admite esos mismos límites sobre events.ts y filtros `device_id`, `type` (1..64 caracteres alfanuméricos/guion/subrayado), `severity=info|warning|error`. Los parámetros desconocidos, arrays y límites inválidos reciben 422.

PUT acepta exclusivamente un objeto con `key` (1..64 caracteres alfanuméricos/guion/subrayado) y `value` (cualquier valor JSON, incluido null, hasta 4096 bytes y profundidad 8). Cuerpo máximo 16384 bytes. Actualiza únicamente la pareja dispositivo/key o la inserta si no existe, dentro de una transacción. Responde 200 con value, updated_at UTC y persisted=true; no se envía al nodo. Las claves y sus significados funcionales se definirán al integrar el consumidor, sin ejecutar sus valores en el backend.

Para verificar, iniciar el mismo servidor local documentado en C1 y, en otra terminal:

```bat
C:\xampp\php\php.exe tests\c2-http.php http://127.0.0.1:18082
```

Las pruebas requieren los tokens locales de C1 y el administrador. Verifican autorización, consultas, filtros, errores, paginación y persistencia de configuración mediante PDO. Agregan dos telemetrías, tres eventos y una configuración de prueba por ejecución, con identidades nuevas; no borran datos ni sobrescriben claves previas. La única comprobación C1 es rechazar el token administrativo en POST, porque cambió el punto de entrada del enrutamiento; no se repite su suite.

Detener el servidor con Ctrl+C al terminar.

## D1 MQTT

Consulte [MQTT_D1.md](MQTT_D1.md) para preparación local privada, verificación
de autenticación/ACL, subscriber y pruebas reproducibles. Se utiliza una instancia
aislada en 127.0.0.1:1884; el broker existente de 1883 no se modifica ni se da por
seguro. No se instalan dependencias. La documentación explica el límite entre
PUBACK MQTT y confirmación de persistencia en MariaDB.

Para la demostración local desde la raíz del repositorio: `powershell.exe -File .\scripts\demo.ps1`. El menú puede iniciar servicios y ejecutar pruebas que escriben en MariaDB; usarlo únicamente durante una demostración autorizada. `scripts/start-lab2.ps1` gestiona los componentes del entorno D2 por separado.
