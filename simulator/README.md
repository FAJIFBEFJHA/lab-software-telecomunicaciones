# Lab 3 — Simulador de nodos virtuales HTTP/HTTPS (Issue #3)

Implementación independiente en Python 3.11+ con biblioteca estándar: tres nodos virtuales, JSON v1, Bearer por nodo, POST telemetría, GET de configuración, reintentos conservando el mensaje original y persistencia local de secuencias/configuración/mensaje pendiente. No requiere placas, XAMPP, Edge real ni dependencias de terceros para probar.

## Advertencias
- El contrato v1 del repositorio **NO** es el JSON del trabajo teórico de temperatura/humedad.
- No modificar los mensajes pendientes ni confundir acuse Edge 201/200 con persistencia en MariaDB.
- No subir tokens, configuraciones privadas, `.runtime/` ni resultados históricos.
- Mock local usa HTTP solo por `127.0.0.1`; en otras computadoras/redes usar HTTPS válido. No desactivar validación de certificados.
- `mock_edge.py`, `mock_control.py` son herramientas de prueba **solamente**. No son producción ni sustituyen al Edge real.

## Instalación Windows (PowerShell)
1. Instalar Python 3.11+ desde https://www.python.org/downloads/windows/ marcando **Add python.exe to PATH** (o `py` launcher), VS Code y GitHub Desktop.
2. En GitHub: Fork del repositorio → GitHub Desktop → File > Clone repository → elegir su fork.
3. Abrir la carpeta clonada en VS Code y usar `Terminal > New Terminal` (PowerShell).
4. Desde la **raíz del repositorio**, configurar **solo tokens de DEMOSTRACIÓN LOCAL** en las dos terminales que se utilizarán:

```powershell
$env:SIM_TOKEN_VIRTUAL_01='DEMOSTRACION_LOCAL_01'
$env:SIM_TOKEN_VIRTUAL_02='DEMOSTRACION_LOCAL_02'
$env:SIM_TOKEN_VIRTUAL_03='DEMOSTRACION_LOCAL_03'
```

Son marcadores ficticios; para integración real, obtener tokens de operador autorizado y no guardarlos en Git.

## Prueba de funcionamiento en dos terminales (desde raíz)
**Terminal A** (servidor de prueba local):
```powershell
py -3 simulator/mock_edge.py
```
Debe aparecer `MOCK EDGE listo: http://127.0.0.1:18083`.

**Terminal B** (simulador):
```powershell
py -3 simulator/simulator.py --config simulator/config.example.json --duration 30 --fresh
```
Se mostrarán mensajes `GENERADO`, `ACUSE HTTP 201` y un resumen al terminar.

En **otra terminal** con el mock en marcha, consultar estadísticas:
```powershell
py -3 simulator/mock_control.py stats
```
Si el directorio inicial es `simulator`, usar rutas sin prefijo, por ejemplo `py -3 simulator.py`.

## Prueba de cambio por nodo
Iniciar el mock y el simulador por al menos 20–30 s. Ejecutar:
```powershell
py -3 simulator/mock_control.py config --node virtual-01 --interval 1000
py -3 simulator/mock_control.py stats
```
Solo `virtual-01` aplicará versión 1 / 1000 ms. `virtual-02` y `virtual-03` seguirán con 5000 ms. El nuevo reporte aparece solo en mensajes nuevos; los antiguos quedan intactos.

## Prueba 503 y pérdida de respuesta
Antes de iniciar el simulador con `--fresh`, activar inyección para secuencia 1:
```powershell
py -3 simulator/mock_control.py fault --node virtual-01 --seq 1 --mode telemetry_503_once
```
El simulador debe marcar un intento transitorio, mantener el mismo JSON `seq=1` y después recibir 201. Alternativamente:
```powershell
py -3 simulator/mock_control.py fault --node virtual-01 --seq 1 --mode telemetry_ack_timeout_once
```
El mock acepta la muestra pero demora la respuesta; el cliente pierde el acuse, reintenta mismo JSON y recibe HTTP 200. El total único se mantiene en uno para esa secuencia. No se necesita que ambos fallos ocurran en la misma corrida.

## Pruebas automáticas
```powershell
py -3 -m unittest discover -s simulator/tests -v
```
Se esperan **8 tests OK**. Guardar evidencia de la consola y resultados auténticos antes del PR. Los mensajes de este README son *resultados esperados*, no afirmaciones de pruebas ejecutadas por la persona que entregue.

## Configuración
Archivo `simulator/config.example.json` (versionable; no contiene tokens):
- `edge_url`: por defecto loopback de pruebas; en integración reemplazar por URL oficial HTTPS de Edge.
- `timeout_s`: plazo HTTP máximo.
- `config_poll_seconds`: frecuencia independiente de consulta de configuración.
- `seed`: semilla de generación determinista.
- `node_id` y `token_env`: identidad y **nombre de variable de entorno**, no el token.
- `initial_interval_ms`: intervalo inicial 1000..60000 ms; en integración base 5000 ms / versión 0.
- `pattern`: `alternate` o `seeded` (reproducible).

Los estados recuperables viven en `simulator/.runtime/*.json`, excluidos de Git. **No** usar `--fresh` al reanudar pruebas reales o de integración, porque reinicia números de secuencia locales y puede causar conflictos con datos ya recibidos en Edge. `--fresh` es solo para un mock limpio, recién iniciado, y pruebas repetibles.

## JSON v1 por muestra
```json
{"node_id":"virtual-01","seq":1,"timestamp":null,"value":1,"rssi":null,"extensions":{"pir_simulated":true,"pir_source":"virtual","config_version":0,"interval_ms":5000}}
```
Solo JSON numérico 0/1; no booleanos como `value`, y `rssi:null` en nodos virtuales. `timestamp:null` es válido para esta simulación.

## Política de errores
- 201 = nuevo, 200 = duplicado idéntico, **siempre** validar `ok`, `data.node_id`, `data.seq`, `meta.api_version`.
- 503/5xx, 408, 429, timeout = reintento con payload original.
- 400/401/403/409/422 = error permanente; registrar y NO repetir indefinidamente.
- GET configuración = aplicar solamente versiones mayores válidas; mantener última versión si falla, llega versión antigua o hay inconsistencia.
- Respaldo local atómico de `pending`, `next_seq`, `config_version` e `interval_ms` para poder reanudar; el mock no guarda datos entre reinicios.

## Archivos entregados
`simulator.py`: nodos, agenda y comunicación; `mock_edge.py`: mock local; `mock_control.py`: inyecciones y estadísticas; `config.example.json`: configuración pública; `tests/test_simulator.py`: pruebas independientes; `README.md`: uso y límites; `.gitignore`: protege estado local.

## Alcance y limitaciones
La prueba mock es aislada y reproduce la interfaz del Issue #1; **no valida** latencia extremo a extremo, persistencia SQLite del Edge real, autenticación real, MariaDB ni control Twin completo. La integración y T06 deben coordinarse y medirse posteriormente contra el backend real. La inyección `ack_timeout` simula pérdida de respuesta con un hilo de servidor local, no una caída física WAN. El simulador prioriza un mensaje pendiente por nodo (no incluye cola de lotes, función exclusiva de Edge).

## Pull Request
Con GitHub Desktop, verificar que se modificó únicamente `simulator/`. Crear commit, Push origin y PR hacia `FAJIFBEFJHA/lab-software-telecomunicaciones:main`. Título sugerido: `[Lab 3] Implementar simulador HTTP/HTTPS de nodos virtuales (#3)`.
Incluya pasos de reproducción, capturas/logs reales sin tokens, número de tests aprobados, limitaciones y `Closes #3`. No realizar merge.
