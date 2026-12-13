# Perfiles HTTPS del Lab 3

Abra esp32_02_https/esp32_02_https.ino. El mismo sketch sirve para ambos nodos. En Arduino IDE seleccione el nodo cambiando el valor predeterminado de LAB3_NODE en NodeProfile.h a 2 o 3 antes de compilar. En Arduino CLI puede seleccionarlo sin editar el archivo:

    arduino-cli compile --fqbn esp32:esp32:esp32 --build-property "compiler.cpp.extra_flags=-DLAB3_NODE=2" esp32_02_https
    arduino-cli compile --fqbn esp32:esp32:esp32 --build-property "compiler.cpp.extra_flags=-DLAB3_NODE=3" esp32_02_https

Ejecute los comandos desde firmware/lab3 con el core ESP32 instalado. Para usar las placas, copie secrets.example.h como secrets_02.h y secrets_03.h junto al sketch. Configure en cada copia el Wi-Fi, la CA y el token de su nodo. Si falta el archivo privado, se usan valores de ejemplo para compilar. Cada perfil tiene su propio espacio de almacenamiento de secuencia y mensajes pendientes.

## Configuración y receptor independiente
El nodo comienza con versión 0 a 5000 ms. Cada 10 segundos pollConfig consulta GET /api/v1/device/config con el Bearer del nodo. Comprueba identidad, versión, API e intervalo y guarda ambas cifras juntas en NVS antes de aplicarlas. Al reiniciar, restoreConfig recupera esos valores. Una respuesta obsoleta, inválida o ausente conserva el último intervalo. Un mensaje ya preparado conserva los bytes originales.

Desde firmware/lab3, con Node.js y OpenSSL, genere un certificado temporal fuera del repositorio y pruebe el receptor en PowerShell:

    openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -addext "subjectAltName=IP:127.0.0.1,DNS:telemetry.lab.test" -keyout "$env:TEMP/lab3-key.pem" -out "$env:TEMP/lab3-cert.pem"
    node tests/receptor.mjs "$env:TEMP/lab3-cert.pem" "$env:TEMP/lab3-key.pem" --self-test

Para usar placas, ejecute el mismo comando node sin --self-test, indique en SERVER_IP la IPv4 LAN de la computadora del receptor y permita TCP 8443 en la LAN. Configure la CA con el certificado de prueba, Wi-Fi y los Bearer exclusivos del fixture (02 o 03 repetido 32 veces). Compile y cargue cada perfil en su placa. El receptor imprime hora de llegada en milisegundos, identidad, secuencia e intervalo reportado. Compare diferencias entre llegadas consecutivas por nodo antes y después del cambio de 5000 a 2000 ms. Corte y restablezca la conexión, y reinicie una placa con un envío pendiente para comprobar continuidad. El escenario de configuración incluye intervalo inválido, versión antigua y 503. El primer POST recibe 503 y el receptor exige el mismo contenido al reintentar.

Resultado comprobado en computadora: la autoprueba HTTPS del receptor pasó para ambas identidades, con rechazo de reintento alterado y acuses 201/200. La autoprueba envía datos sintéticos y no ejecuta el sketch. Compilación ESP32, medición del ritmo del firmware y prueba física pendientes.

### Prueba de la política usada por el sketch
Desde firmware/lab3, ejecute `clangd --check=tests/policy.cpp` o `c++ -std=c++11 -fsyntax-only tests/policy.cpp`. Las aserciones se evalúan sobre SamplingPolicy.h, que el firmware usa para aceptar versiones y decidir cuándo generar la siguiente muestra. Se comprobaron el límite de 4999/5000 ms, el de 1999/2000 ms, el desbordamiento de millis(), la precisión de versión y el rechazo de intervalos y versiones inválidos. Resultado de clangd: 0 errores. Son pruebas con tiempos de entrada controlados. La medición de tiempos de llegada por HTTPS sigue pendiente.

Para verificar las dos compilaciones en Windows desde la raíz del repositorio, con el paquete de placas ESP32 instalado, ejecute:

    powershell -ExecutionPolicy Bypass -File .\firmware\lab3\tests\compilar.ps1

El script verifica ambos perfiles e informa cuáles fallan. Puede seleccionar otra placa con el parámetro -Board.

La autoprueba también corta la conexión después de registrar seq=1 y antes de responder. Para ambos nodos comprueba que la repetición alterada recibe 409, la idéntica recibe 200 y seq=2 recibe 201. Verifica además un salto de secuencia, la identidad cruzada y una credencial desconocida. Los tiempos impresos por la autoprueba corresponden al cliente de prueba en la computadora.

## IP manual (Arduino-ESP32 3.3.8)
En secrets_02.h y secrets_03.h configure SERVER_IP con la IPv4 del servidor HTTPS sin esquema ni puerto, SERVER_TLS_PORT con su puerto y SERVER_TLS_NAME con el nombre DNS incluido en el certificado. Si ya existen esos archivos, agregue la línea SERVER_IP del ejemplo. Ambos nodos pueden usar el mismo destino y deben tener tokens distintos. DirectServerTlsClient conecta por IP y conserva el nombre para Host, SNI y verificación del certificado en GET y POST. No requiere descubrimiento UDP ni resolución DNS del servidor. El reloj sigue necesitando sincronización para TLS.

## Captura física del 13 de diciembre de 2026

Se compilaron ambos perfiles y se probaron por separado en una placa. Para repetir la transición con una configuración ya guardada, detenga el receptor anterior y ejecute desde firmware/lab3 con un nombre de CSV nuevo fuera del repositorio:

    node tests/receptor.mjs "$env:TEMP/lab3-cert.pem" "$env:TEMP/lab3-key.pem" --capturar "$env:TEMP/transicion-03.csv"

Use el certificado cuyo nombre y CA están configurados en la placa. La primera consulta puede devolver 503 hasta recibir la versión efectiva. El receptor solicita una versión superior a 5000 ms y, tras cuatro muestras de esa versión, otra a 2000 ms. El primer registro de cada versión queda sin delta para evitar mezclar periodos.

En esp32-03, la versión 2 (secuencias 176 a 179) produjo intervalos de 5164, 4860 y 4941 ms. La versión 3 (180 a 304) produjo 124 intervalos con mediana de 2007 ms y media de 2214 ms. Las llegadas variaron entre 536 y 8466 ms. Se verificó el cambio de ritmo en el receptor HTTPS independiente. Quedan pendientes la comprobación simultánea con dos placas y la integración con Edge.
