# 01 — Línea base (motor 0.2)

Valores re-puntuados con el checker corregido; la medición original figura en los documentos enlazados.

| Serie | Corridas | Éxito real | Falsos positivos |
|---|---|---|---|
| Corrección (A–E) | 5 | 3/5 | 1 (A) |
| Benchmark ×5 | 5 | 1/5 | 0 |
| Aceptación Electron | 1 | 0/1 | 0 |

Detalle: [pruebas de corrección](../reliability/05-real-correction-tests.md) y [benchmark](../reliability/06-benchmark-results.md).

Las tres causas dominantes eran del motor, no solo del modelo: el oráculo de CLI generado por el LLM, el README de plantilla mostrado al desarrollador y la falta de una comprobación numérica independiente. Las tres se cambiaron antes de medir 0.3.
