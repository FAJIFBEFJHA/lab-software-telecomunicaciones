# Monitor de rendimiento en tiempo real · Lab 3

## Inicio en la laptop

En PowerShell, desde esta carpeta, ejecuta un comando.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Iniciar-Monitor.ps1
```

El lanzador usa **Windows PowerShell 5.1 o PowerShell 7 en Windows** y **.NET SDK 10**. Abre **127.0.0.1:18743** en el navegador y el proceso sirve ambas vistas desde el mismo origen. En la primera compilación necesita `Microsoft.Data.Sqlite 10.0.12` y sus dependencias en la caché habitual o acceso al origen NuGet configurado. Para una restauración desde una carpeta local que ya contenga los paquetes, pasa `-OrigenNuGet`. El monitor compilado funciona con el runtime ASP.NET Core 10 local y sus archivos publicados.

Por omisión lee `%LOCALAPPDATA%\Lab3Integration\edge.sqlite` y busca la consola más reciente de Edge (`edge*.log`, `edge*.txt` o `edge*.out`) en `service-logs`. Si la instalación usa otra ruta, pásala explícitamente. El monitor vuelve a consultar las fuentes interrumpidas.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Iniciar-Monitor.ps1 -BaseSQLite "$env:LOCALAPPDATA\Lab3Integration\edge.sqlite" -RegistroEdge "$env:LOCALAPPDATA\Lab3Integration\service-logs\edge.stdout.log"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Iniciar-Monitor.ps1 -Detener
```

`-Puerto` cambia el puerto de loopback. `-SinAbrir` deja el navegador a cargo del operador. `-Sesiones` cambia el destino de los archivos del monitor. El predeterminado es `%LOCALAPPDATA%\Lab3Monitor\sesiones`, con una carpeta distinta para las pruebas aisladas. Conserva bases, registros y exportaciones de campaña fuera del repositorio. Para inspeccionar copias archivadas, usa `-Modo Aislado` junto con las rutas de la copia de SQLite y del log.

`-Simulador` recibe el directorio que contiene `latency-*.jsonl`. `-OrdenesTwin` recibe el JSONL `lab3.twin_order.v1` del ejecutor de la campaña, que registra aceptación posterior al commit, acuse PUT, estado pendiente y aplicación observada por Twin. `-CapturaRed` admite resúmenes `lab3.network_window.v1` de la sesión, con ventana UTC, paquetes y bytes IPv4. Configura la captura en la sesión del ensayo aislado cuyo puerto se mide. Las fuentes registran observaciones sin leer cuerpos HTTP ni credenciales.

## Operar el monitor

- **Monitor** refresca la vista cada segundo. SQLite se consulta cada 2 s y el registro de Edge se sigue cada 1 s. Las tasas utilizan 10 s consecutivos de cobertura. La selección de 1 min, 5 min o sesión completa cambia el eje compartido. El nodo filtra la copia de observaciones del recolector.
- **Pausar vista** congela la ventana y los paneles. La adquisición continúa y la barra conserva el estado actual de cada fuente. El cursor de un gráfico se sincroniza con los demás. También admite flechas y `Escape` al enfocarlo.
- **Marcar evento** admite anotaciones y las marcas de inicio de corte, restablecimiento y cierre del horizonte. La recuperación compara originales únicos aceptados durante el corte con confirmaciones de Edge dentro del horizonte. La cifra cerrada conserva la instantánea observada. Para confirmar conservación definitiva, hace falta cotejar las claves con MariaDB en la laptop.
- **Reiniciar contadores** abre una nueva línea base de los conteos del registro. **Exportar sesión** descarga las observaciones, marcas, fuentes y corridas actuales en JSON. El recolector guarda además un diario JSONL con sus capturas y una ficha JSON por corrida cerrada. Los posibles huecos del diario se indican en la vista y la exportación en memoria.
- **Comparación** registra cada modo durante una ventana fija. Usa dos corridas con la misma huella de originales ofrecidos, descripción de condiciones, procedencia y duración. Describe la revisión, nodos, cadencia, transporte, condición inicial y frontera de medición en ambas. La comparación muestra aumentos y reducciones y verifica si los POST observados contradicen el modo declarado. Los conteos de confirmación se limitan a la cohorte y al cierre de cada corrida.

### Alcance de las cifras

| Dato | Definición en el monitor |
| --- | --- |
| Recepción y entrega | Originales durables en SQLite y confirmaciones registradas por Edge, respectivamente. |
| Latencia de entrega | Diferencia entre `received_at` y `delivered_at` de Edge, con p50, p95 y cobertura de muestras. |
| Tráfico hacia backend | Cuerpo HTTP **preparado** en Edge. Los registros con UTC verificable pueden alimentar B/s. Con texto sin hora se conserva el acumulado observado desde que el monitor empieza a leer. |
| Duplicados, conflictos y errores | Eventos observados en los mensajes existentes. Los duplicados de ingesta dependen del registro detallado de aceptación de Edge. Los conflictos de Edge y rechazos de backend se muestran por separado. |
| Recuperación | Confirmaciones observadas por Edge de la cohorte seleccionada. Un corte sin originales o sin cobertura suficiente se muestra como **Sin medición**. |
| Simulador → Edge | p95 de intentos con acuse durable confirmado por el simulador. La exportación conserva también los intentos fallidos. |
| Captura IPv4 | Bytes hacia el puerto exclusivo de backend durante una ventana atribuible. El panel identifica esa capa y el gráfico conserva la serie del cuerpo HTTP. |
| Órdenes Twin | Duración desde aceptación backend y desde acuse PUT hasta observar versión e intervalo aplicados, cuando existen esas marcas. |
| Sin medición directa | Latencia de acuse de las placas y duplicados de backend en vivo. La campaña aislada coteja la unicidad en MariaDB. |

La serie temporal abre huecos al perder la fuente y vuelve a calcular tasas al recuperar una ventana cubierta. La hora de la instantánea SQLite y la registrada en cada línea se conservan por separado de la adquisición y del refresco visual. La campaña del 15/12 verificó SQLite, log Edge, latencia virtual y convergencia en la laptop. El impacto del monitor sobre la carga requiere un ensayo pareado.

### Verificación de la adquisición

```powershell
dotnet build .\Monitor\Lab3.Monitor.csproj -c Release
node .\verificacion\monitor.cjs
```

La prueba de escritorio usa Node.js 24 con `node:sqlite` y crea archivos desechables de **entorno aislado**. Cada base parte de 8 000 filas históricas sintéticas y los casos incorporan originales y líneas nuevas. Para incluir el navegador, indica el ejecutable de Edge o Chromium en `LAB3_MONITOR_TEST_BROWSER`. La prueba verifica la distribución a 1920 × 1080, el cursor, la pausa y los dos modos. `LAB3_MONITOR_SCREENSHOT` permite guardar una captura fuera de los resultados experimentales.

Se verificaron en escritorio el inicio y la detención con el lanzador, usando una copia archivada de SQLite con su WAL y un registro histórico etiquetado como aislado. El conteo de sesión comenzó al seguir el registro. Las corridas sintéticas verificaron tasas, latencia, cola, umbral, recuperación, pérdida y regreso de fuentes, contadores, exportación y persistencia de las comparaciones. La prueba de Edge pasó a **1920 × 1080** y el operador aprobó el diseño visual.

| Adquisición aislada en escritorio | Lecturas observadas | p50 (ms) | p95 (ms) | Máximo (ms) |
| --- | ---: | ---: | ---: | ---: |
| SQLite, con 8 000 filas históricas sintéticas por base | 15 | 7,455 | 41,419 | 41,419 |
| Lectura incremental del registro sintético | 27 | 0,752 | 4,330 | 8,581 |

Antes de publicar, la misma prueba pasó desde una copia limpia en una ruta con espacios, usando Windows PowerShell 5.1 y un origen NuGet local explícito. La repetición midió p95 de **42,758 ms** para SQLite y **3,756 ms** para el log.

El coste de adquisición se mide con el reloj monotónico del recolector. Para SQLite incluye apertura, consultas y cierre de la lectura. Para el log incluye resolución, lectura y parseo del bloque incremental. La escritura del diario y el renderizado se ejecutan fuera de esos intervalos temporales.

Para repetir la medición de coste en la laptop, anota el tamaño de SQLite y del WAL, la cadencia y el número de nodos. Usa ventanas equivalentes con y sin recolector y mantén constante la instrumentación en ambas. Calcula p50/p95 y máximo de `costMs` por fuente sobre los registros `source` del diario. Contrasta CPU y E/S del proceso, crecimiento del WAL, fallos de lectura y retraso de adquisición con las tasas y latencias del sistema. Si las lecturas afectan la campaña, ajusta y documenta la frecuencia del recolector antes de comparar corridas.

En la laptop quedan pendientes el traslado, la verificación de las rutas y del formato temporal del registro, la medida de impacto bajo carga real y la comprobación con el proyector. También quedan pendientes el cotejo en MariaDB y la instrumentación de los paneles sin fuente.
