# Campaña y operación de Lab 3

La campaña requiere Windows, el entorno privado existente, Python 3.10+, .NET 10, Node.js 24, PHP y MariaDB de XAMPP. T06 usa Wireshark/Npcap en loopback. Desde la raíz, `powershell -File scripts/lab3/Ejecutar-Campana.ps1` inicia la integración, registra T01/T05/T07, ejecuta T02–T06 en aislamiento y consolida el resultado en la carpeta `Lab3-Evidencias` junto al repositorio. Una corrida usa su propia carpeta y conserva resultados parciales cuando una etapa falla.

`python -B scripts/lab3/vivo.py iniciar` arranca la demostración con las identidades ya aprovisionadas. `estado` consulta los servicios y el simulador. `detener` cierra en orden el simulador, el monitor y los servicios. Twin está en `http://127.0.0.1:18086` y el monitor en `http://127.0.0.1:18743`.

Para repetir casos aislados concretos, `node scripts/lab3/campana.mjs <salida-nueva> T04,T06` ejecuta solo los seleccionados. `python -B scripts/lab3/vivo.py medir --output <salida-nueva>` vuelve a registrar la cohorte real y la cronología. `paquete.py` recibe las carpetas integral, aislada, comparación y destino, en ese orden. Las capturas y credenciales quedan en sus ubicaciones locales.
