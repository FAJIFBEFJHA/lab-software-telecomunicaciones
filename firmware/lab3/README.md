# Perfiles HTTPS del Lab 3

Abra esp32_02_https/esp32_02_https.ino. El mismo sketch sirve para ambos nodos. En Arduino IDE seleccione el nodo cambiando el valor predeterminado de LAB3_NODE en NodeProfile.h a 2 o 3 antes de compilar. En Arduino CLI puede seleccionarlo sin editar el archivo:

    arduino-cli compile --fqbn esp32:esp32:esp32 --build-property "compiler.cpp.extra_flags=-DLAB3_NODE=2" esp32_02_https
    arduino-cli compile --fqbn esp32:esp32:esp32 --build-property "compiler.cpp.extra_flags=-DLAB3_NODE=3" esp32_02_https

Ejecute los comandos desde firmware/lab3 con el core ESP32 instalado. Para usar las placas, copie secrets.example.h como secrets_02.h y secrets_03.h junto al sketch. Configure en cada copia el Wi-Fi, la CA y el token de su nodo. Si falta el archivo privado, se usan valores de ejemplo para compilar. Cada perfil tiene su propio espacio de almacenamiento de secuencia y mensajes pendientes.

## Configuración y receptor independiente

El nodo comienza con versión 0 a 5000 ms si no tiene una configuración guardada. `pollConfig` consulta `GET /api/v1/device/config` con el Bearer del nodo. El periodo inicial es 2000 ms y se programa desde que termina la consulta anterior. Puede cambiarse por perfil con `LAB3_CONFIG_POLL_MS` en el archivo privado, o por argumento de compilación. El token admite exactamente 64 caracteres hexadecimales minúsculos.

El firmware comprueba identidad, versión, API e intervalo. Una versión superior válida se guarda junto con el intervalo en NVS antes de aplicarse. `restoreConfig` recupera ambas cifras al reiniciar. Una versión anterior, una repetición, un intervalo contradictorio para la misma versión o una respuesta inválida conservan el último intervalo. Un mensaje ya preparado conserva sus bytes, incluso al aplicar otra versión.

Desde firmware/lab3, con Node.js y OpenSSL, genere un certificado temporal fuera del repositorio y pruebe el receptor en PowerShell:

    $probe = Join-Path $env:TEMP ('lab3-fw-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $probe | Out-Null
    openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=telemetry.lab.test -addext "subjectAltName=IP:127.0.0.1,DNS:telemetry.lab.test" -keyout "$probe/key.pem" -out "$probe/cert.pem"
    node tests/receptor.mjs "$probe/cert.pem" "$probe/key.pem" --self-test

Para usar placas, ejecute el mismo comando node sin --self-test, indique en SERVER_IP la IPv4 LAN de la computadora del receptor y permita TCP 8443 en la LAN. Configure la CA con el certificado de prueba, Wi-Fi y los Bearer exclusivos del fixture (02 o 03 repetido 32 veces). Compile y cargue cada perfil en su placa. El receptor imprime hora de llegada en milisegundos, identidad, secuencia e intervalo reportado. Compare diferencias entre llegadas consecutivas por nodo antes y después del cambio de 5000 a 2000 ms. Corte y restablezca la conexión, y reinicie una placa con un envío pendiente para comprobar continuidad. El escenario de configuración incluye intervalo inválido, versión antigua y 503. El primer POST recibe 503 y el receptor exige el mismo contenido al reintentar.

**Evidencia original de Miguel en computadora.** La autoprueba HTTPS del receptor pasó para ambas identidades, con rechazo de reintento alterado y acuses 201/200. El cliente de la autoprueba usa datos sintéticos. La captura física posterior está registrada más abajo.

### Prueba de la política usada por el sketch
Desde `firmware/lab3`, ejecute `c++ -std=c++11 -fsyntax-only tests/policy.cpp` con un compilador C++ configurado. Miguel comprobó con `clangd` el límite de 4999/5000 ms, el de 1999/2000 ms, el desbordamiento de `millis()`, la precisión de versión y el rechazo de intervalos y versiones inválidos. Las aserciones usan tiempos de entrada controlados. La revisión añadió comprobaciones del token y de los límites de vigencia en UTC.

Para verificar las dos compilaciones en Windows desde la raíz del repositorio, con el paquete de placas ESP32 instalado, ejecute:

    powershell -ExecutionPolicy Bypass -File .\firmware\lab3\tests\compilar.ps1

El script verifica ambos perfiles e informa cuáles fallan. Puede seleccionar otra placa con el parámetro -Board.

La autoprueba también corta la conexión después de registrar seq=1 y antes de responder. Para ambos nodos comprueba que la repetición alterada recibe 409, la idéntica recibe 200 y seq=2 recibe 201. Verifica además un salto de secuencia, la identidad cruzada y una credencial desconocida. Los tiempos impresos por la autoprueba corresponden al cliente de prueba en la computadora.

## IP manual (Arduino-ESP32 3.3.8)
En secrets_02.h y secrets_03.h configure SERVER_IP con la IPv4 del servidor HTTPS sin esquema ni puerto, SERVER_TLS_PORT con su puerto y SERVER_TLS_NAME con el nombre DNS incluido en el certificado. Si ya existen esos archivos, agregue la línea SERVER_IP del ejemplo. Ambos nodos pueden usar el mismo destino y deben tener tokens distintos. DirectServerTlsClient conecta por IP y conserva el nombre para Host, SNI y verificación del certificado en GET y POST. No requiere descubrimiento UDP ni resolución DNS del servidor. El reloj sigue necesitando sincronización para TLS.

El core ESP32 3.3.8 conserva el certificado del servidor y verifica la CA y el nombre. El binario mbedTLS de esa versión trae `CONFIG_MBEDTLS_HAVE_TIME_DATE` desactivado. Por ello el sketch comprueba, con el reloj UTC, la vigencia de la CA configurada y de los certificados recibidos. Si la comprobación falla, cierra la conexión antes de que HTTPClient escriba el Bearer. Use el PEM de la CA de Edge y una hora SNTP válida.

## Captura física de Miguel del 13 de diciembre de 2026

Se compilaron ambos perfiles y se probaron por separado en una placa. Para repetir la transición con una configuración ya guardada, detenga el receptor anterior y ejecute desde firmware/lab3 con un nombre de CSV nuevo fuera del repositorio:

    node tests/receptor.mjs "$probe/cert.pem" "$probe/key.pem" --capturar "$probe/transicion-03.csv"

Use el certificado cuyo nombre y CA están configurados en la placa. La primera consulta puede devolver 503 hasta recibir la versión efectiva. El receptor solicita una versión superior a 5000 ms y, tras cuatro muestras de esa versión, otra a 2000 ms. El primer registro de cada versión queda sin delta para evitar mezclar periodos.

En esp32-03, la versión 2 (secuencias 176 a 179) produjo intervalos de 5164, 4860 y 4941 ms. La versión 3 (180 a 304) produjo 124 intervalos con mediana de 2007 ms y media de 2214 ms. Las llegadas variaron entre 536 y 8466 ms. Se verificó el cambio de ritmo en el receptor HTTPS independiente. La comprobación simultánea de ambas placas y su integración con Edge se completaron durante la campaña integral del 15 de diciembre de 2026, junto con los tres productores virtuales (T01 y T05).

## Verificación de revisión del PR #8

Referencia `415344b`, con sus seis commits originales, comparada con `main` en `b7298d4`. Desde el ancestro común `30c5428`, el PR añadió 10 archivos en `firmware/lab3/` y `main` cambió 27 archivos en otras rutas. Se comprobaron cero rutas comunes, cero colisiones de archivo/directorio y cero conflictos en la simulación de solo lectura de `git merge-tree --trivial-merge`.

| Comprobación | Resultado de referencia en `415344b` |
| --- | --- |
| Arduino-ESP32 3.3.8, FQBN `esp32:esp32:esp32` | Compilaron `esp32-02` y `esp32-03` con el encabezado de ejemplo. Cada perfil ocupó 1 054 224 bytes de programa y 48 816 bytes de variables globales. |
| `SamplingPolicy` | Aserciones originales aprobadas con `clangd --check`. |
| Receptor HTTPS | Autoprueba aprobada para ambos nodos. Incluyó 503, reintento byte a byte, acuse perdido después de aceptar, duplicado 200, acuse 201 y rechazo de conflicto e identidad. |
| Secretos | `git check-ignore` confirmó la exclusión de `secrets_02.h` y `secrets_03.h`. Solo se rastrea la plantilla. |

### Alcance de las correcciones

- El periodo del GET pasa de 10 000 a 2000 ms por defecto y se puede configurar. Se valida el formato exacto del Bearer antes de iniciar Wi-Fi.
- GET y POST siguen siendo síncronos en la tarea de comunicaciones y usan el mismo diseño de NVS. Al regresar de un GET, el ciclo siguiente vuelve a medir Wi-Fi y `millis()` antes de muestrear. Esto evita fechar el muestreo con el tiempo previo a una consulta lenta. Los plazos de TCP, handshake y espera de lectura configurados son 1500/3000/1500 ms para GET y 3000/5000/5000 ms para POST. Las fases y los reintentos pueden retrasar las muestras. Los datos físicos originales muestran variación y no aíslan la causa de cada retraso.
- Se comprobó en `libmbedx509.a` de 3.3.8 que `mbedtls_x509_time_is_past` y `mbedtls_x509_time_is_future` devuelven 0 sin consultar la fecha. El cliente ahora comprueba vigencia antes de entregar el socket a HTTPClient. Se conservaron CA, nombre de servidor, SNI e IPv4 manual.
- Se revisó la recuperación de los dos registros NVS. `config` recupera versión e intervalo válidos. `state` guarda en un solo blob la secuencia reservada y el cuerpo pendiente. Se confirma la escritura antes de transmitir y se limpia el pendiente después de un acuse válido. El core ejecuta `nvs_set_blob` seguido de `nvs_commit`. Los espacios `e1-esp32-02` y `e1-esp32-03` y el formato del pendiente se conservan. En esta revisión preliminar no se verificó un reinicio físico con ambos registros presentes; la campaña integral posterior no acredita específicamente ese escenario.

### Comandos de regresión

Desde la raíz del repositorio. Usar el core Arduino-ESP32 3.3.8 ya instalado.

~~~powershell
$cli = "$env:LOCALAPPDATA\Programs\Arduino IDE\resources\app\lib\backend\resources\arduino-cli.exe"
& $cli core list
powershell -NoProfile -ExecutionPolicy Bypass -File .\firmware\lab3\tests\compilar.ps1 -Cli $cli

$compiler = "$env:LOCALAPPDATA\Arduino15\packages\esp32\tools\esp-x32\2601\bin\xtensa-esp32-elf-g++.exe"
& $compiler -std=c++11 -fsyntax-only firmware/lab3/tests/policy.cpp
& $compiler -std=c++11 -fsyntax-only -DLAB3_NODE=3 -DLAB3_CONFIG_POLL_MS=3500 firmware/lab3/tests/policy.cpp
~~~

El receptor se ejecuta con `--self-test` y el par PEM temporal indicado arriba. Para probar el contrato con Edge real se necesita `edge/Edge.Api/bin/Release/net10.0/Edge.Api.dll` y el mismo certificado de prueba autofirmado para `telemetry.lab.test`. Usar una carpeta temporal privada para los PEM y el PFX.

~~~powershell
$env:LAB3_TEST_PFX_PASSWORD = [Guid]::NewGuid().ToString('N')
openssl pkcs12 -export -inkey "$probe/key.pem" -in "$probe/cert.pem" -out "$probe/edge.pfx" -passout env:LAB3_TEST_PFX_PASSWORD
node firmware/lab3/tests/edge-contract.mjs "$probe/cert.pem" "$probe/edge.pfx"
Remove-Item Env:LAB3_TEST_PFX_PASSWORD
~~~

`$probe` es el directorio temporal donde se generaron `cert.pem` y `key.pem`. El cliente de prueba representa el formato de telemetría del sketch. Edge usa SQLite aislada y obtiene configuraciones de un receptor fixture en loopback. El ensayo comprueba los acuses y la compatibilidad v1. Los casos de rechazo TLS de equipo se validan en la integración física.

### Resultados de regresión

| Comprobación | Resultado observado |
| --- | --- |
| Arduino-ESP32 3.3.8 | Los perfiles `esp32-02` y `esp32-03` compilaron con el encabezado de ejemplo. Cada uno ocupó 1 054 864 bytes de programa y 48 816 bytes de variables globales. |
| Aserciones C++ | Pasaron con el compilador Xtensa, incluida la variante del perfil 3 a 3500 ms. Se cubrieron token mal formado, caducidad, certificado aún no válido, límites UTC y reloj ausente. |
| Receptor HTTPS independiente | Pasó la autoprueba original para las dos identidades tras las correcciones. |
| Edge .NET real por HTTPS | Con IP de loopback y SNI `telemetry.lab.test`, ambas identidades consultaron 0/5000 y luego 1/2000. Los POST dieron 201, 200 al repetir el original y 409 al cambiar ese mismo contenido. Edge denegó el token en mayúsculas con 401 y la identidad cruzada con 403. El cliente de prueba rechazó SAN y CA discordantes. |
| Validación de fechas en computadora | OpenSSL aceptó el certificado de prueba con CA y nombre correctos y lo rechazó con fecha posterior a su vencimiento. Esta prueba y las aserciones verifican los casos de fecha en computadora. La integración física posterior confirmó la comunicación HTTPS de ambas placas con Edge; los casos negativos de vigencia, CA y SAN en las placas no quedan acreditados por esta prueba en computadora. |

## Preparar las dos placas para la integración física

1. Aprovisionar `esp32-02` y `esp32-03` como nodos `physical` de Lab 3. Configurar sus Bearer privados y distintos en Edge y en los archivos privados `secrets_02.h` y `secrets_03.h`. Trabajar con la [instalación del backend](../../docs/lab3/backend/README.md) y la [configuración HTTPS de Edge](../../edge/README.md#https-con-certificados-confiables).
2. Copiar `secrets.example.h` a cada nombre privado. Completar `WIFI_SSID`, `WIFI_PASSWORD`, `SERVER_IP`, `SERVER_TLS_PORT`, `SERVER_TLS_NAME`, `TLS_ROOT_CA` y `DEVICE_TOKEN`. Guardar en `EXPECTED_FACTORY_MAC` los seis bytes de la MAC de fábrica leída con esptool para ese perfil. Si la MAC difiere, el firmware informa el bloqueo por serie antes de abrir NVS o iniciar Wi-Fi. La IP es la IPv4 LAN de Edge. El nombre debe figurar en el SAN del certificado servido por Kestrel. Mantener acceso a SNTP. Configurar `INITIAL_SEQUENCE` únicamente para una instalación sin estado y comprobar que su rango esté libre.
3. Identificar el puerto y el perfil de cada placa. Verificar que la distribución de particiones coincida con la que está instalada. El comando siguiente usa la distribución default y conserva NVS al actualizar una placa con esa misma distribución.

~~~powershell
$board = 'esp32:esp32:esp32:PartitionScheme=default,EraseFlash=none'
$sketch = '.\firmware\lab3\esp32_02_https'
$build02 = Join-Path $env:TEMP 'lab3-esp32-02'
$build03 = Join-Path $env:TEMP 'lab3-esp32-03'
& $cli compile --fqbn $board --build-property 'compiler.cpp.extra_flags=-DLAB3_NODE=2' --output-dir $build02 $sketch
if ($LASTEXITCODE -ne 0) { throw 'Falló el perfil esp32-02' }
& $cli compile --fqbn $board --build-property 'compiler.cpp.extra_flags=-DLAB3_NODE=3' --output-dir $build03 $sketch
if ($LASTEXITCODE -ne 0) { throw 'Falló el perfil esp32-03' }
& $cli board list
~~~

4. Cuando se autorice la carga, sustituir los puertos por los que se identificaron y cargar cada artefacto. En Arduino IDE mantener `Erase All Flash Before Sketch Upload` en `Disabled` y la misma distribución de particiones.

~~~powershell
& $cli upload --fqbn $board --port $port02 --input-dir $build02 $sketch
& $cli upload --fqbn $board --port $port03 --input-dir $build03 $sketch
~~~

5. Comprobar identidad y conexión por el monitor de 115200 baudios y la última secuencia en MariaDB. Si la versión restaurada en la placa es mayor o igual a la deseada de un backend nuevo, reconciliar mediante cambios autorizados de intervalo hasta que la versión deseada supere la reportada. Para una placa con versión 3 y backend nuevo en 0/5000, se pueden solicitar 2000, 3000, 4000 y 5000 ms para alcanzar versión 4. Esperar su reporte y recién entonces solicitar 2000 ms para medir la transición.
6. Medir ambas placas por separado y simultáneamente. Con un mensaje pendiente y sin borrar memoria, reiniciar la placa durante la prueba de recuperación. Confirmar secuencia y bytes tras el reinicio, el intervalo aplicado, la deduplicación y el reporte en Twin. Repetir la verificación TLS con CA incorrecta, SAN discordante y certificado vencido en un entorno de prueba.
