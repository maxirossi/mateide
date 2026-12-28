# Protección térmica

`src/autonomous/thermal.ts`, independiente del modelo. Sensor: `k10temp Tctl` (también `zenpower`, `coretemp`, `x86_pkg_temp`). No cambia BIOS, governor ni configuración del sistema.

| Desde | Acción |
|---|---|
| 80 °C | advertencia |
| 85 °C | la siguiente inferencia usa la mitad de los threads |
| 90 °C | cancela la inferencia, descarga el modelo y pausa; reanuda 5 °C por debajo (histéresis). Máximo 15 min |
| 93 °C | detiene y notifica; no se reanuda solo (en la app, hasta reiniciarla) |

Lee cada 2 s y registra cada 10 s. Sin lectura del sensor se detiene. Los límites son configurables. Los scripts de experimentos no arrancan sin sensor. Threads por defecto: 4.

## Calibración (una inferencia, qwen2.5-coder:7b, 4 threads)

139 s, de 58 °C en reposo a un máximo de 76,5 °C, todavía subiendo despacio. 6,9 tok/s, igual que con 8 threads en las corridas anteriores (6,9–7,2), que habían llegado a 96 °C. Datos: `artifacts/autonomous-experiment/16-mate-notes/thermal-calibration.json`.

## Límites

- Solo se vigila durante las inferencias, no mientras corre la aplicación generada.
- No verifica la refrigeración física. La causa de los dos cuelgues sigue sin confirmar.

## En la prueba real

Los límites se detectaron a tiempo, pero la calibración quedó corta: con pedidos largos, 4 threads pasaron los 93 °C (ver 09). Descargar el modelo se agregó después y falta probarlo con Ollama real.
