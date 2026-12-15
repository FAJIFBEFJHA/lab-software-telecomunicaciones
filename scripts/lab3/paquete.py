"""Consolida resultados integrales y aislados en un paquete local de evidencia."""

import argparse
import csv
from datetime import datetime
import html
import json
import math
from pathlib import Path
import shutil
import subprocess


REPO = Path(__file__).resolve().parents[2]


def load(path, fallback=None):
    return json.loads(path.read_text(encoding='utf-8-sig')) if path.exists() else fallback


def milliseconds(value):
    return datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp() * 1000


def percentile(values, fraction):
    return sorted(values)[math.ceil(len(values) * fraction) - 1] if values else None


def save(path, text):
    path.write_text(text.rstrip() + '\n', encoding='utf-8')


def number(value, decimals=2):
    return 'sin medición' if value is None else f'{value:.{decimals}f}'.replace('.', ',')


def figures(directory, title, unit, entries):
    values = [value for _, value in entries if value is not None]
    if not values:
        return
    ceiling = max(values) * 1.25 or 1
    height = 86 + 61 * len(entries)
    colors = ('#13638b', '#a14a18')
    pieces = [f'<svg xmlns="http://www.w3.org/2000/svg" width="960" height="{height}" viewBox="0 0 960 {height}" role="img">',
              f'<title>{html.escape(title)}</title><rect width="100%" height="100%" fill="#ffffff"/>',
              '<g font-family="Segoe UI, Arial, sans-serif" fill="#172635">',
              f'<text x="28" y="40" font-size="26" font-weight="700">{html.escape(title)}</text>']
    for index, (label, value) in enumerate(entries):
        y = 81 + 61 * index
        width = 550 * (value or 0) / ceiling
        pieces.append(f'<text x="28" y="{y + 18}" font-size="19">{html.escape(label)}</text>')
        pieces.append(f'<rect x="242" y="{y}" width="550" height="22" fill="#edf1f4"/>')
        if value is not None:
            text = f'{number(value, 0 if isinstance(value, int) else 2)} {unit}'
            pieces.append(f'<rect x="242" y="{y}" width="{width:.1f}" height="22" fill="{colors[index % 2]}"/>')
        else:
            text = 'Sin medición'
        pieces.append(f'<text x="{254 + width:.1f}" y="{y + 18}" font-size="17">{html.escape(text)}</text>')
    bottom = height - 24
    pieces.extend([f'<path d="M242 {bottom}h550" stroke="#8998a5"/>',
                   f'<text x="242" y="{bottom + 16}" font-size="13">0</text>',
                   f'<text x="792" y="{bottom + 16}" font-size="13" text-anchor="end">{number(ceiling, 0)} {html.escape(unit)}</text>',
                   '</g></svg>'])
    save(directory, '\n'.join(pieces))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('integral', type=Path)
    parser.add_argument('aislado', type=Path)
    parser.add_argument('comparacion', type=Path)
    parser.add_argument('destino', type=Path)
    parser.add_argument('--actualizar', action='store_true', help='Actualiza un paquete de Lab 3 ya generado')
    args = parser.parse_args()
    output = args.destino.resolve()
    for source in (args.integral, args.aislado, args.comparacion):
        if source.resolve() in (output, *output.parents) or output in source.resolve().parents:
            parser.error('El paquete requiere una carpeta independiente de las corridas.')
    evidence = output / 'evidencia'
    plots = output / 'graficos'
    if args.actualizar and not (output / 'README.md').read_text(encoding='utf-8').startswith('# Campaña experimental Lab 3\n'):
        parser.error('El destino debe ser un paquete generado previamente por Lab 3.')
    output.mkdir(parents=True, exist_ok=args.actualizar)
    evidence.mkdir(exist_ok=args.actualizar)
    plots.mkdir(exist_ok=args.actualizar)
    live = args.integral
    isolated = args.aislado
    comparison = args.comparacion
    for name in ('edge-cohorte.json', 'mariadb-cohorte.json', 'twin-cohorte.json', 'autorizacion.json',
                 'ordenes-twin.json', 'latencia-productor.jsonl', 'edge-ventana.jsonl', 'edge-ventana.json',
                 'monitor-estado.json', 'monitor-sesion.json', 'resultado-integral.json'):
        if (live / name).is_file():
            (evidence / 'integral').mkdir(exist_ok=True)
            shutil.copyfile(live / name, evidence / 'integral' / name)
    for id in ('T02-T03', 'T04', 'T05'):
        if (isolated / id).is_dir():
            shutil.copytree(isolated / id, evidence / id, dirs_exist_ok=args.actualizar)
    for id in ('T06-Individual', 'T06-Batch'):
        if (comparison / id).is_dir():
            shutil.copytree(comparison / id, evidence / id, dirs_exist_ok=args.actualizar)

    orders = load(live / 'ordenes-twin.json', [])
    cohort = load(live / 'edge-cohorte.json', [])
    live_status = load(live / 'resultado-integral.json', {}).get('estado', 'NO EJECUTADO')
    isolate_states = load(isolated / 'estados-aislados.json', {})
    comparison_state = load(comparison / 'estados-aislados.json', {}).get('T06', {}).get('estado', 'NO EJECUTADO')
    producer_file = live / 'latencia-productor.jsonl'
    producer = [json.loads(line) for line in producer_file.read_text(encoding='utf-8').splitlines() if line] if producer_file.exists() else []
    ack_times = [row['duration_ms'] for row in producer if row['result'] in ('accepted_new', 'accepted_duplicate')]
    edge_window = load(live / 'edge-ventana.json') if (live / 'edge-ventana.json').is_file() else cohort
    delivered = [row['delivered_at'] - row['received_at'] for row in edge_window if row['delivered_at'] is not None
                 and row['delivered_at'] >= row['received_at']]
    convergences, ack_convergences = [], []
    for row in orders:
        if row['backend_accepted_utc'] and row['converged_utc']:
            convergences.append(milliseconds(row['converged_utc']) - milliseconds(row['backend_accepted_utc']))
        if row['converged_utc']:
            seen = row.get('put_ack_to_observation_ms')
            ack_convergences.append(seen if seen is not None else milliseconds(row['converged_utc']) -
                                    milliseconds(row['put_ack_utc']))
    reversals = sum(milliseconds(row['put_ack_utc']) < milliseconds(row['backend_accepted_utc'])
                    for row in orders if row['backend_accepted_utc'])
    acks_ok = len(ack_times)
    t07 = 'APROBADO' if acks_ok and delivered and len(convergences) == len(orders) == 10 and reversals == 0 else 'INCOMPLETO'
    metrics = [row for row in load(isolated / 'metricas-aisladas.json', []) if row['caso'] != 'T06']
    metrics.extend(row for row in load(comparison / 'metricas-aisladas.json', []) if row['caso'] == 'T06')

    def add(case, name, value, unit):
        metrics.append(dict(caso=case, modo='integral', metrica=name, valor=value, unidad=unit))

    add('T01', 'identidades cotejadas', len({row['node_id'] for row in cohort}), 'nodos')
    add('T01', 'originales Edge y MariaDB cotejados', len(cohort), 'muestras')
    add('T05', 'órdenes observadas con aplicación', len(convergences), 'órdenes')
    add('T05', 'órdenes observadas como pendientes', sum(row['pending_observed_utc'] is not None for row in orders), 'órdenes')
    add('T07', 'acuses virtuales válidos', acks_ok, 'acuses')
    add('T07', 'entregas Edge confirmadas en la ventana', len(delivered), 'muestras')
    origins = [('productor virtual a acuse Edge', ack_times), ('Edge durable a confirmación definitiva', delivered),
               ('aceptación backend a observación Twin', convergences), ('acuse PUT a observación Twin', ack_convergences)]
    for name, observations in origins:
        add('T07', 'p50 ' + name, percentile(observations, .50), 'ms')
        add('T07', 'p95 ' + name, percentile(observations, .95), 'ms')
    add('T07', 'acuse físico medido', None, 'ms')

    with (output / 'resultados.csv').open('w', encoding='utf-8-sig', newline='') as stream:
        table = csv.DictWriter(stream, fieldnames=('caso', 'modo', 'metrica', 'valor', 'unidad'))
        table.writeheader()
        table.writerows(metrics)
    with (output / 'cronologia-twin.csv').open('w', encoding='utf-8-sig', newline='') as stream:
        names = tuple(dict.fromkeys(field for order in orders for field in order)) or ('node_id', 'version', 'interval_ms')
        table = csv.DictWriter(stream, fieldnames=(*names, 'backend_a_observacion_ms'))
        table.writeheader()
        for row in orders:
            delta = milliseconds(row['converged_utc']) - milliseconds(row['backend_accepted_utc']) if row['converged_utc'] and row['backend_accepted_utc'] else None
            table.writerow({**row, 'backend_a_observacion_ms': delta})

    empty_comparison = dict(posts=None, bodyBytes=None, accepted=None, stored=None, deliveryMedian=None,
                            deliveryP95=None, plan={'experiment': {'sha256': 'sin registro'}})
    individual = load(comparison / 'T06-Individual' / 'resultado.json', empty_comparison)
    batch = load(comparison / 'T06-Batch' / 'resultado.json', empty_comparison)
    individual_bytes = (individual.get('capture') or {}).get('bytes')
    batch_bytes = (batch.get('capture') or {}).get('bytes')
    t06 = 'INCOMPLETO' if comparison_state == 'APROBADO' and (individual_bytes is None or batch_bytes is None) else comparison_state
    reduction = 100 * (individual_bytes - batch_bytes) / individual_bytes if individual_bytes and batch_bytes else None
    t02, t03, t04, t05 = (isolate_states.get(case, {}).get('estado', 'NO EJECUTADO') for case in ('T02', 'T03', 'T04', 'T05'))
    if t05 == 'APROBADO' and live_status != 'APROBADO':
        t05 = 'INCOMPLETO'
    sha = individual['plan']['experiment']['sha256']
    changed_intervals = ', '.join(str(interval) for interval in sorted({row['interval_ms'] for row in orders[::2]})) or 'sin registro'
    restored_intervals = ', '.join(str(interval) for interval in sorted({row['interval_ms'] for row in orders[1::2]})) or 'sin registro'
    figures(plots / 'solicitudes.svg', 'Solicitudes Edge → backend', 'POST', [('Individual', individual['posts']), ('Lotes', batch['posts'])])
    figures(plots / 'trafico-ipv4.svg', 'Tráfico IPv4 Edge → backend', 'B', [('Individual', individual_bytes), ('Lotes', batch_bytes)])
    figures(plots / 'confirmacion-edge.svg', 'Latencia Edge → confirmación definitiva', 'ms',
            [('Individual · p50', individual['deliveryMedian']), ('Lotes · p50', batch['deliveryMedian']),
             ('Individual · p95', individual['deliveryP95']), ('Lotes · p95', batch['deliveryP95'])])
    figures(plots / 'convergencia.svg', 'Aceptación backend → aplicación observada en Twin', 'ms',
            [(node, percentile([milliseconds(row['converged_utc']) - milliseconds(row['backend_accepted_utc']) for row in orders
                                if row['node_id'] == node and row['converged_utc'] and row['backend_accepted_utc']], .50))
             for node in dict.fromkeys(row['node_id'] for row in orders)])

    save(output / 'trazabilidad.md', f'''# Rúbrica y matriz T01–T07

| Criterio de la rúbrica | Máximo | Casos y evidencia |
| --- | ---: | --- |
| Arquitectura e integración | 5 | T01. Cotejo de identidades, recepción durable, procesamiento, MariaDB y Twin. |
| Demostración funcional y resiliencia | 7 | T01–T05. Cohorte integral, ventanas, corte y reinicio, acuses perdidos y control. |
| Validación experimental y resultados | 4 | T03, T06 y T07. Recuperación, tráfico IPv4, latencias, convergencia y conservación. |
| Presentación oral y dominio técnico | 4 | Material de apoyo en `Miguel.md` y `metodologia.md`. Sustentación oral **NO EJECUTADO**. |

La asignación de puntajes corresponde al evaluador. Los estados siguientes se aplican a la evidencia de la campaña.

| ID | Estado | Alcance | Evidencia |
| --- | --- | --- | --- |
| T01 | {live_status} | Integral, dos ESP32 y tres productores virtuales | `evidencia/integral/*-cohorte.json`, acuses JSONL y log Edge. |
| T02 | {t02} | Tres nodos virtuales y servicios reales aislados | `evidencia/T02-T03/durante-corte.json` y `acuses-edge.json`. |
| T03 | {t03} | Corte real del proceso backend y reinicio abrupto de Edge en Windows | `evidencia/T02-T03/recuperacion.json`. |
| T04 | {t04} | Backend y Edge aislados con un intermediario local para descartar respuestas | `evidencia/T04/relay-acuses.json` e `idempotencia.json`. |
| T05 | {t05} | Órdenes en los cinco nodos en vivo. Caída y permisos ampliados en aislamiento | `cronologia-twin.csv` y `evidencia/T05/twin-recuperacion.json`. |
| T06 | {t06} | Dos bases aisladas e independientes, mismo plan y misma configuración de la carga | `evidencia/T06-*/resultado.json`, captura y `resultados.csv`. |
| T07 | {t07} | Tramos virtual → Edge, Edge → confirmación y aceptación backend → observación Twin | JSONL integral, SQLite consultado en modo lectura y `cronologia-twin.csv`. |
| T07 · acuse de ESP32 | NO EJECUTADO | El productor físico carece de reloj de envío y acuse con precisión suficiente | `producer_timestamp:null` en la cohorte física. |

**APROBADO** acredita las aserciones del alcance declarado. **FALLIDO** indica una aserción incumplida. **INCOMPLETO** indica evidencia parcial o una ejecución bloqueada. **NO EJECUTADO** indica ausencia de ensayo.
''')

    revision = subprocess.check_output(['git', 'rev-parse', '--short', 'HEAD'], cwd=REPO, text=True).strip()
    save(output / 'metodologia.md', f'''# Metodología y condiciones

- Integración en Windows con dos ESP32 y tres instancias lógicas del simulador. Edge Kestrel HTTPS por el hotspot con CA y SNI existentes. Backend y Twin PHP 8.2.12, MariaDB 10.4.32 y Edge .NET 10. Revisión publicada `{revision}` con instrumentación local de esta campaña. Se conservaron secuencias, bases, certificados e intervalos iniciales. La cohorte cotejó las claves de SQLite y MariaDB y comprobó que Twin había observado esa secuencia o una posterior.
- Los cambios de orden usaron {changed_intervals} ms y las restauraciones {restored_intervals} ms. El backend marcó `accepted_at` inmediatamente después del commit. El cliente marcó la recepción del acuse PUT con el reloj preciso de Windows. La observación se tomó tras recibir el GET de Twin que igualó deseado y reportado. Se sondeó cada 250 ms más el tiempo de respuesta. La duración desde el acuse se midió también con reloj monotónico. Se detectaron {reversals} inversiones aceptación–acuse. Las confirmaciones incluyen la demora de envío, persistencia y validación del acuse por Edge.
- El JSONL del simulador mide cada POST con reloj monotónico, desde antes de abrir la conexión hasta validar el acuse durable, incluido el TLS donde aplica. Se incluyeron acuses correctos en la ventana integradora. La latencia física de captación/envío a acuse queda sin medición. El campo de tiempo de los ESP32 en la cohorte fue nulo y la prueba conservó el firmware operativo.
- T02/T03 usaron 12 originales conocidos, tres identidades y umbral inclusivo del 75 %. Los duplicados se excluyeron del procesamiento. El backend PHP se detuvo y Edge se terminó con originales pendientes; la recuperación se cotejó por claves y contenido con MariaDB. La instancia histórica siguió operando durante las inyecciones de fallos.
- T04 perdió una respuesta individual y una de lote después de recibir el resultado confirmado del backend real. El reenvío observó estado 200 e idempotencia. Un lote repetido incluyó entradas idéntica, en conflicto y nueva; el backend respondió por entrada. T05 llevó el backend aislado a caída real y verificó recuperación con sesión Twin, separación de privilegios y convergencia reportada.
- T06 usó una corrida por modo, tres nodos, seis originales por nodo, 1000 ms de intervalo, semilla 2026, lote máximo tres y espera 2400 ms. Consultas de configuración deshabilitadas para ambos modos. Misma huella de originales `{sha}`. El conteo de POST y bytes de cuerpo procede del registro Edge. Wireshark/Npcap capturó pasivamente IPv4 en loopback hacia el puerto exclusivo del backend aislado durante 13 s por modo. La suma usa `ip.len`, incluye cabeceras IPv4/TCP, retransmisiones y control TCP en dirección Edge → backend mientras la captura estuvo activa. El snaplen de 44 B conserva cabeceras de DLT_NULL/IPv4/TCP sin cuerpo HTTP. La dirección de respuesta y las consultas de control quedan fuera del total. La diferencia de latencia corresponde a estas dos corridas y a ese parámetro de agrupación.
- Percentiles por rango más próximo. Las reducciones usan `(individual - lotes) / individual`. El conjunto de evidencia conserva la capa y la unidad de cada métrica. El monitor vivo conserva su propio diario. La campaña no comparó el coste de adquisición con series repetidas de monitor encendido y apagado.
- Las primeras corridas quedaron en carpetas de diagnóstico contiguas. Se corrigieron el formulario de sesión, una consulta de inspección de MariaDB y la resolución del lanzador Python. Se repitió la cronología al detectar redondeo del reloj de Windows en el acuse PUT. Los CSV de la entrega usan las corridas comprobadas con esas correcciones.

## Lectura del código

| Responsabilidad | Ruta de implementación |
| --- | --- |
| Productor virtual y acuses monotónicos | `simulator/simulator.py`, `simulator/edge_http.py` |
| Ingesta y persistencia | `edge/Edge.Api/Controllers/TelemetryController.cs`, `edge/Edge.Api/Storage/SqliteTelemetryStore.cs` |
| Ventanas y umbral | `edge/Edge.Api/Storage/SqliteTelemetryStore.Processing.cs` |
| Reintentos y lotes | `edge/Edge.Api/Services/TelemetryDeliveryWorker.cs`, `src/TelemetryBatch.php` |
| Idempotencia definitiva | `src/TelemetryService.php`, `sql/schema.sql` |
| Twin y marca del commit | `src/TwinRepository.php`, `digital-twin/src/Backend.php` |
| Monitor y campaña | `dashboard-validacion/Monitor`, `scripts/lab3` |
''')

    live_summary = (f'Dos ESP32 y tres productores virtuales con identidades propias. Cotejo de {len(cohort)} originales '
                    f'en Edge y MariaDB. Los cinco nodos aplicaron {changed_intervals} ms y volvieron a {restored_intervals} ms. '
                    f'Twin observó {len(convergences)} convergencias.') if live_status == 'APROBADO' else live_status
    resilience_summary = ('Edge procesó 12 muestras durante el corte y detectó el umbral inclusivo en una de tres ventanas. '
                          'Tras reiniciar Edge se recuperaron 12/12 originales en MariaDB. Se descartaron dos respuestas '
                          'posteriores a la persistencia, con cero filas duplicadas.') if (t02, t03, t04) == ('APROBADO',) * 3 else (
                          f'T02 {t02}, T03 {t03} y T04 {t04}. Consultar la trazabilidad.')
    comparison_summary = (f'Ambos modos conservaron {individual["stored"]}/{individual["accepted"]} originales. '
                          f'Los POST bajaron de {individual["posts"]} a {batch["posts"]}. IPv4 pasó de {individual_bytes} a '
                          f'{batch_bytes} B, reducción de {number(reduction)} %. El cuerpo HTTP pasó de {individual["bodyBytes"]} '
                          f'a {batch["bodyBytes"]} B. La latencia p95 de confirmación pasó de {individual["deliveryP95"]} '
                          f'a {batch["deliveryP95"]} ms.') if t06 == 'APROBADO' else t06
    save(output / 'Miguel.md', f'''# Resultados para las diapositivas

- **Integración.** {live_summary}
- **Resiliencia aislada.** {resilience_summary}
- **Comparación aislada.** {comparison_summary}
- **Latencia y control en vivo.** p95 virtual → acuse durable {number(percentile(ack_times, .95))} ms, n={acks_ok}. p95 Edge → confirmación {number(percentile(delivered, .95))} ms, n={len(delivered)}. p95 aceptación en backend → Twin observó aplicación {number(percentile(convergences, .95))} ms, n={len(convergences)}. La latencia de acuse físico quedó sin medición por falta de tiempo fiable de envío de la placa.
- **Para la defensa.** El tamaño y la espera del lote redujeron las solicitudes y elevaron la espera de confirmación en esta carga. La recuperación y los fallos inducidos se midieron en instancias desechables. Los intervalos físicos se observaron en la telemetría reportada a Twin.

Los gráficos en `graficos/` están en SVG. Las cifras y estados están en `resultados.csv`, `cronologia-twin.csv` y `trazabilidad.md`.
''')
    save(output / 'README.md', '''# Campaña experimental Lab 3

- `trazabilidad.md` relaciona los criterios de la rúbrica, los casos y el alcance de la evidencia.
- `resultados.csv` y `cronologia-twin.csv` contienen métricas, unidades y marcas de tiempo.
- `metodologia.md` describe condiciones, límites y rutas de código para el informe.
- `Miguel.md` sintetiza resultados y los gráficos SVG están en `graficos/`.
- `evidencia/` contiene consultas en lectura, registros originales, respuestas por intento y capturas de cabeceras IPv4. Conservar localmente.
''')
    print(output)


if __name__ == '__main__':
    main()
