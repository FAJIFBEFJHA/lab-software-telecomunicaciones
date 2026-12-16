# Software de Telecomunicaciones — Laboratorio 3

Plataforma distribuida de telemetría, Edge Computing y Digital Twin. **Este README describe el Laboratorio 3, que es el alcance vigente del proyecto.** El Laboratorio 2 se conserva como antecedente y como base del backend reutilizado; no forma parte del despliegue actual de telemetría.

**Estado al 15/12/2026:** integración de cinco nodos y campaña T01–T07 ejecutadas en la laptop, con los alcances especificados abajo. Los cambios de automatización e instrumentación se integraron mediante el [PR #16](https://github.com/FAJIFBEFJHA/lab-software-telecomunicaciones/pull/16).

## Arquitectura vigente

```mermaid
flowchart LR
    D["Device<br/>2 ESP32 físicos + 3 nodos virtuales"]
    E["Edge · ASP.NET Core<br/>SQLite, ventanas, cola durable"]
    B["Backend PHP · API REST"]
    DB[("MariaDB")]
    T["Digital Twin<br/>estado deseado/reportado"]
    M["Monitor · .NET<br/>métricas y registros"]
    D -->|"POST HTTPS · JSON v1"| E
    E -->|"Acuse durable 201/200"| D
    E -->|"POST HTTP local · individual/lote"| B
    B -->|"Confirmación por original"| E
    B --> DB
    D <-->|"GET config y respuesta"| E
    E <-->|"GET config y respuesta"| B
    T <-->|"GET estado / PUT config"| B
    E -. "SQLite solo lectura + logs" .-> M
    D -. "JSONL del simulador" .-> M
    T -. "Cronología de órdenes" .-> M
```

- **Productores:** dos placas ESP32 (`esp32-02`, `esp32-03`) y tres identidades virtuales Python. Las placas simulan el PIR por paridad de secuencia; no se acredita detección de movimiento físico. Cada identidad conserva su secuencia y reintenta el mismo original.
- **Edge:** autentica, valida y confirma la recepción tras persistir en SQLite. Procesa ventanas y umbrales localmente, consulta configuración y entrega originales individualmente o por lotes al backend. La caída del backend no equivale a una caída de Edge.
- **Backend:** PHP/MariaDB. Reutiliza el contrato v1 y la lógica de persistencia del laboratorio anterior. La restricción de unicidad por dispositivo/secuencia y la comparación de contenido evitan insertar nuevamente un original ya almacenado. La configuración deseada del Lab 3 está versionada en `devices`.
- **Digital Twin:** fachada PHP y panel web. El operador solicita un intervalo; el backend almacena la versión deseada, Edge la consulta y cada productor informa en una muestra posterior su versión e intervalo aplicados. El acuse del PUT no acredita por sí solo la aplicación.
- **Monitor:** observa SQLite y los registros de Edge, acuses del simulador y cronología de órdenes sin participar en la entrega de telemetría.

El enlace productor–Edge utiliza HTTPS con la CA de confianza del entorno; los servicios integrados en la laptop se comunican localmente mediante HTTP en loopback. **MQTT, Mosquitto, topics y PUBACK no intervienen en la campaña del Lab 3.** Son antecedentes del Lab 2.

## Código y documentación vigente

| Módulo | Ruta / documentación |
| --- | --- |
| Firmware (dos perfiles físicos) | [firmware/lab3/README.md](firmware/lab3/README.md) |
| Simulador Python | [simulator/README.md](simulator/README.md) |
| Edge .NET 10 y SQLite | [edge/README.md](edge/README.md) |
| Backend PHP/MariaDB | [docs/lab3/backend/README.md](docs/lab3/backend/README.md) |
| Digital Twin | [digital-twin/README.md](digital-twin/README.md) |
| Monitor en tiempo real | [dashboard-validacion/README.md](dashboard-validacion/README.md) |
| Operación y campaña automatizada | [scripts/lab3/README.md](scripts/lab3/README.md) |
| Contratos de integración | [Issue #1](https://github.com/FAJIFBEFJHA/lab-software-telecomunicaciones/issues/1) |

El backend compartido se encuentra en `src/` y `public/`. El nombre histórico del namespace PHP `Lab2` no indica que se esté ejecutando MQTT. Para la base dedicada del Lab 3, seguir la guía del backend: **no ejecutar completos los archivos históricos `sql/schema.sql` y `sql/seed.sql` sobre el entorno operativo**; contienen referencias explícitas a la base del Lab 2. El esquema común y la migración `sql/lab3-backend.sql` se usan conforme a esa guía.

## Operación en la laptop

Con el hotspot y el entorno privado ya aprovisionados, ejecutar desde la raíz del repositorio:

```powershell
python -B scripts/lab3/vivo.py iniciar
python -B scripts/lab3/vivo.py estado
```

- Digital Twin: `http://127.0.0.1:18086/`.
- Monitor de rendimiento: `http://127.0.0.1:18743/`.

Para detener los servicios en orden:

```powershell
python -B scripts/lab3/vivo.py detener
```

La [guía de campaña](scripts/lab3/README.md) contiene los requisitos del entorno existente, los comandos de ejecución y la generación del paquete de evidencias. No ejecutar las herramientas históricas de arranque o prueba del Lab 2 para demostrar el Lab 3.

## Validación experimental

Resumen de la campaña del 15/12/2026. Los resultados se refieren a las condiciones registradas; no representan una garantía de comportamiento universal ni sustituyen la demostración presencial.

| Caso | Alcance | Resultado observado |
| --- | --- | --- |
| T01 | Integral | 5 identidades y 5 originales cotejados entre Edge, MariaDB y Twin. |
| T02 | Aislado | 12 originales procesados durante la caída del backend; una de tres ventanas alcanzó el umbral inclusivo del 75 %. |
| T03 | Aislado | 12/12 originales recuperados tras corte y reinicio de Edge. |
| T04 | Aislado | Dos acuses perdidos después de persistir; reintentos idempotentes sin filas duplicadas. |
| T05 | Integral y aislado | Diez órdenes observadas en cinco nodos (3000 ms y retorno a 5000 ms); permisos y recuperación del Twin comprobados en aislamiento. |
| T06 | Aislado | 18/18 originales conservados por modo; 18 → 6 POST; 11 892 → 6138 B IPv4 en dirección Edge → backend (−48,39 %). p95 de confirmación: 376 → 2450 ms. |
| T07 | Integral | p95 virtual → acuse Edge: 49,33 ms (n=35); Edge → confirmación: 575 ms (n=55); aceptación backend → aplicación observada en Twin: 8995,57 ms (n=10). |

T06 corresponde a una corrida por modo con la misma carga, capturando IPv4 unidireccional por loopback. Los bytes de cuerpo HTTP preparados no son bytes de red. El acuse físico ESP32 no se midió por falta de una marca temporal fiable. La convergencia del Twin corresponde a una observación posterior al reporte, no al instante exacto de aplicación. Las capturas, datos brutos y el informe experimental son materiales separados, conservados por el equipo fuera del repositorio.

## Laboratorio 2: archivo histórico

La [documentación original del Lab 2](docs/README_LAB2.md), [el mapa histórico](docs/MAPA_DEL_PROYECTO.md), el [roadmap anterior](docs/ROADMAP.md), el [informe anterior](docs/Informe_Laboratorio_2.docx) y las campañas P14, P15 y LOAD se conservan para trazabilidad. **No emplear sus topologías, métricas, firmwares MQTT ni pruebas T01–T05 como descripción o evidencia del Lab 3.** No se requiere borrar el código reutilizado ni alterar sus nombres internos para distinguir ambos alcances.

## Privacidad

Las bases operativas, credenciales, claves privadas, tokens, registros y capturas de campaña permanecen fuera de Git. Usar los ejemplos versionados y las rutas de operación de cada módulo; nunca incluir valores reales de secretos en commits ni en el material de sustentación.
