# Digital Twin · Lab 3

Panel 2D para consultar telemetría PIR y controlar el intervalo de transmisión de los nodos registrados. La cuadrícula se construye a partir de las identidades devueltas por el backend. [Issue #1](https://github.com/FAJIFBEFJHA/lab-software-telecomunicaciones/issues/1) · [Issue #6](https://github.com/FAJIFBEFJHA/lab-software-telecomunicaciones/issues/6)

## Arquitectura

~~~text
Navegador → fachada PHP → backend PHP/MariaDB
Productor → Edge .NET → backend PHP/MariaDB
Productor ← GET de configuración en Edge ← backend
~~~

| Archivo | Función |
| --- | --- |
| `public/index.php` | Entrada HTTP, login, logout y rutas del panel. |
| `src/Runtime.php` | Configuración privada, verificación de contraseña, sesión y CSRF. |
| `src/Backend.php` | Cliente HTTP del backend. Valida la forma del acuse y devuelve únicamente los campos públicos del contrato. |
| `src/page.php` y `public/styles.css` | Acceso, cuadrícula 2D adaptable y detalle del nodo. |
| `public/app.js` | Sondeo, conservación de lecturas, control y medición de convergencia. |
| `config.example.php` | Plantilla sin credenciales. |
| `tests/integration.mjs` y `tests/environment.mjs` | Ensayo local reproducible, entorno temporal y comprobaciones del navegador. |

## Instalación y configuración privada

Se necesita PHP 8.2 con cURL y sesiones. Para la ejecución usar el backend PHP/MariaDB integrado, iniciado según su guía con una base y una cuenta dedicadas a Lab 3. El origen local por defecto es `http://127.0.0.1:18083`. [Guía del backend](../docs/lab3/backend/README.md)

1. Copiar `config.example.php` a un directorio privado fuera del repositorio y del directorio público. Guardar allí una copia de trabajo, por ejemplo `twin.config.php`.
2. Colocar en `read_bearer` y `control_bearer` los tokens originales de lectura y control del backend. Son valores distintos. El backend conserva los hashes correspondientes en su propio `twin.local.json`.
3. Definir en `control_nodes` las identidades habilitadas en la fachada. La lista de control del backend también debe autorizar cada identidad.
4. Definir cada cuenta local en `users` con rol `viewer` u `operator` y su `password_hash` de PHP. El rol `viewer` consulta, el rol `operator` puede controlar dentro del ámbito permitido. Se puede retirar la cuenta `consulta` si la instalación requiere solo operadores.
5. Ajustar `backend_origin`, `poll_ms`, `stale_ms` y `backend_timeout_ms`. Los valores de ejemplo son 2 s, 15 s y 3 s para sondeo, antigüedad y plazo HTTP respectivamente. Se admite un origen HTTPS o HTTP en una dirección literal de loopback.

Para generar el hash de una cuenta en PowerShell 5.1, con `$php` y `$private` ya definidos, se puede usar el siguiente comando. Usar una contraseña propia de hasta 72 bytes. Abrir el archivo de salida en el editor privado para completar la configuración y retirar ese archivo cuando ya no sea necesario.

~~~powershell
$credential = Read-Host 'Contraseña de la cuenta Twin' -AsSecureString
$credentialPtr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($credential)
$previousEncoding = $OutputEncoding
try {
    $clearTwinPassword = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($credentialPtr)
    $OutputEncoding = [Text.UTF8Encoding]::new($false)
    $privateHash = $clearTwinPassword | & $php -r 'echo password_hash(rtrim(stream_get_contents(STDIN), chr(13).chr(10)), PASSWORD_DEFAULT);'
    [IO.File]::WriteAllText("$private\hash-cuenta.tmp", $privateHash)
} finally {
    $OutputEncoding = $previousEncoding
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($credentialPtr)
    Remove-Variable -Name clearTwinPassword,privateHash -ErrorAction SilentlyContinue
}
~~~

Desde la raíz del repositorio, con el backend Lab 3 iniciado

~~~powershell
$php = 'C:\xampp\php\php.exe'
$private = 'C:\DatosPrivados\lab3-twin'
New-Item -ItemType Directory -Force -Path "$private\sessions", "$private\tmp" | Out-Null
$env:LAB3_TWIN_CONFIG = "$private\twin.config.php"
& $php -d display_errors=0 -d display_startup_errors=0 -d "session.save_path=$private\sessions" -d "sys_temp_dir=$private\tmp" -d "upload_tmp_dir=$private\tmp" -S 127.0.0.1:18086 -t .\digital-twin\public
~~~

Abrir `http://127.0.0.1:18086/` e iniciar sesión. En una publicación HTTPS, usar `digital-twin/public/` como única raíz web, encaminar las rutas de aplicación a `index.php` y configurar el servidor PHP para reconocer HTTPS. La cookie de sesión usa `HttpOnly`, `SameSite=Strict` y `Secure` en HTTPS. Login, logout y control verifican CSRF. La fachada libera el bloqueo de sesión antes de llamar al backend.

| Ruta de la fachada | Acceso |
| --- | --- |
| `GET /api/nodes` | Sesión de consulta u operador. |
| `PUT /api/nodes/{node_id}/config` | Sesión de operador, identidad autorizada, cabecera `X-CSRF-Token` y JSON `{"interval_ms":1400}`. |

La fachada llama exclusivamente a `GET /api/v1/twin/nodes` y `PUT /api/v1/twin/nodes/{node_id}/config`. Los Bearer y los hashes se conservan en el servidor. La UI recibe un indicador `can_control` por nodo y un valor CSRF vinculado a la sesión.

## Estados del panel

| Etiqueta | Significado |
| --- | --- |
| **Backend disponible** | La última consulta al backend respondió con el contrato esperado. |
| **Lectura interrumpida** | La consulta falló, fue denegada, venció o devolvió una respuesta inválida. Se muestra la última lectura válida con aviso de desactualización. |
| **PIR desconocido** | El nodo registrado todavía carece de muestra. |
| **Muestra desactualizada** | La antigüedad desde `received_at` supera el umbral. Es una propiedad de la muestra. |
| **Desconocido** | La última muestra válida carece de reporte de configuración. |
| **Pendiente** | Deseado y reportado difieren, o está pendiente verificar un PUT aceptado. |
| **Sincronizado** | Una lectura válida y vigente muestra la misma versión y el mismo intervalo en el deseado y el reportado. |
| **Sin verificar** | Falló la lectura actual y la configuración visible procede de la última consulta válida. |

La hora de la muestra es la recepción en MariaDB en UTC. La antigüedad depende de los relojes del navegador y del servidor. La conectividad física requeriría una señal propia. Un PUT acredita que se guardó el deseado. Una consulta posterior al acuse debe mostrar la pareja de versión e intervalo esperada como deseada y reportada para confirmar la aplicación.

## Medición y demostración

- Abrir el panel con la cuenta operadora. Mostrar el conteo, los tipos de nodo y el detalle de una muestra. Si se usa un productor de prueba, identificarlo durante la demostración.
- Seleccionar un nodo autorizado que consulte la configuración a través de Edge. Cambiar el intervalo. Mostrar la versión deseada, el reporte anterior y el estado pendiente.
- Cuando el productor obtenga y aplique el nuevo intervalo, su siguiente muestra deberá reportar `config_version` e `interval_ms` efectivos en `extensions`. Mostrar el reporte coincidente y el tiempo observado.
- Detener el PHP de Lab 3 durante una consulta y reiniciarlo. El panel conserva la vista, indica que quedó desactualizada y reanuda la lectura al recuperar el backend.

El cronómetro usa `performance.now()` en el navegador. El inicio es el procesamiento del acuse HTTP del PUT. El final es el procesamiento del primer GET válido, iniciado después del acuse, que muestra la pareja esperada. Se muestra la duración en milisegundos y la hora UTC de observación. Para un PUT que conserva la versión ya conocida, el panel confirma la coincidencia sin medir una aplicación nueva. Una orden reemplazada deja de contar.

Cada consulta se programa al finalizar la anterior, más `poll_ms`. La medición incluye la espera de sondeo y el tiempo de las consultas. Con sondeo sano, el desfase de observación puede abarcar aproximadamente un ciclo de consulta más su viaje HTTP. Las lecturas lentas, fallidas o suspendidas en la pestaña amplían esa incertidumbre. La cifra corresponde a la observación del reporte y no permite fechar el instante exacto de aplicación dentro del productor.

## Pruebas reproducibles

En Windows, desde la raíz, con PHP/XAMPP, Node.js 24, Microsoft Edge y la compilación Release de Edge .NET 10 disponible.

~~~powershell
dotnet build .\edge\Edge.Api\Edge.Api.csproj -c Release --no-restore
node .\digital-twin\tests\integration.mjs
~~~

El ensayo crea una instancia MariaDB desechable, levanta el backend integrado, la fachada y Edge .NET, y dispara una sesión de Microsoft Edge sin ventana. Usa puertos libres de loopback y un perfil temporal. Las variables `LAB3_TEST_PHP`, `LAB3_MARIADB_BIN` y `LAB3_TEST_BROWSER` permiten indicar rutas alternativas. `LAB3_TWIN_SCREENSHOT` puede señalar una ruta privada fuera del repositorio para conservar la captura de escritorio. El relevo HTTP de prueba inyecta únicamente los casos de forma inválida y demora. Las consultas y escrituras positivas llegan a PHP/MariaDB reales.

### Resultados observados el 13/12/2026

La suite terminó con código 0 usando el backend de `04a41ff`, PHP 8.2.12, MariaDB 10.4.32, Edge .NET 10 y Microsoft Edge en Windows.

| Prueba | Resultado |
| --- | --- |
| Acceso y privacidad | Lectura autorizada y denegada, cookie de sesión, rotación al iniciar, contraseña incorrecta, CSRF en login/PUT/logout y cierre efectivo. Los recursos inspeccionados carecían de Bearer y hashes. |
| Cuadrícula | Lista vacía al iniciar. Las altas aparecieron en el sondeo sin recargar. Se distinguieron un nodo de tipo físico, dos virtuales y muestras ausentes. Se inspeccionó la captura de escritorio y se comprobó la disposición a 1440 y 390 px. |
| Telemetría | El nodo físico de prueba conservó secuencia 10, PIR activo y su fecha UTC tras llegar la secuencia 9. El panel mostró su procedencia simulada y el estado desactualizado. |
| Control | Se admitieron 1000 y 60000 ms. Se rechazaron el valor inferior, el superior y un intervalo en cadena. Se verificó el rechazo por rol, por ámbito local y por ámbito del backend. El rechazo remoto apareció en el panel. |
| Convergencia | El PUT desde el navegador guardó versión 4 a 1400 ms mientras el reporte seguía en versión 3 a 5000 ms. Tras obtener el nuevo intervalo en Edge .NET, el cliente de prueba esperó 1400 ms y publicó una nueva muestra con la configuración efectiva. PHP/MariaDB expuso el reporte 4/1400. El panel observó la convergencia en **1721 ms** a las **19:26:40 UTC**, con sondeo de 400 ms. Repetir el mismo PUT mientras estaba pendiente conservó la versión y la medición. |
| Resiliencia | Se verificaron la respuesta inválida y el timeout mediante el relevo, y la caída deteniendo el PHP real. Se mantuvo la última vista con aviso, se deshabilitó el control durante el fallo y el sondeo se recuperó al reiniciar PHP. DevTools registró un máximo de un GET de sondeo en vuelo. |

## Límites

El seguimiento de órdenes y su cronómetro viven en la pestaña. Al recargar, el panel recupera el estado actual del backend. El control de cuentas es local a la fachada y permite una lista de nodos para los operadores. El ensayo usa un cliente de prueba como productor y puertos de loopback. La integración física de los cinco módulos y la campaña T01–T07 del sistema completo quedan pendientes.
