# Benchmarks de proyectos (qwen2.5-coder:7b)

Cinco pedidos de biblioteca estándar, cada uno en un workspace vacío, sin intervención humana. El resultado lo decide un chequeo independiente del motor. Una corrida por proyecto y versión: sirve para encontrar defectos, no para estimar una tasa.

`FAILED_VALIDATION` significa que el motor declaró éxito y el chequeo original lo rechazó.

Los resultados están re-puntuados con el verificador corregido (dos defectos, ver `artifacts/autonomous-experiment/PROGRESS-notes.md`). Los originales están en cada `report.json`; el re-puntaje, en `rescore.json`.

## Motor 0.3

| Proyecto | Resultado original del arnés | Independiente | Veredicto | Cobertura declarada | Duración (s) | Tokens in/out | Inferencias | Herramientas | Correcciones | Replanes | Debugger |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Calculator | FAILED_VALIDATION | todos pasan | certificado y funciona | 10/10 | 300 | 1889/1584 | 4 | 9 | 0 | 0 | 0 |
| Temperature Converter | FAILED_VALIDATION | fallan: invalid_value_rejected | **falso positivo** | 10/10 | 312 | 2462/1558 | 4 | 11 | 0 | 0 | 0 |
| Password Generator | FAILED_MODEL | fallan: length_and_categories, passwords_differ, digits_only, letters_only, zero_length_rejected | fallido y no funciona | 0/11 | 332 | 2444/1852 | 5 | 3 | 0 | 0 | 0 |
| Todo List | FAILED_MODEL | todos pasan | falso negativo (funciona) | 1/11 | 295 | 2823/1619 | 6 | 5 | 1 | 0 | 0 |
| Inventory Manager | SUCCESS_AFTER_CORRECTION | todos pasan | certificado y funciona | 11/11 | 549 | 4934/2861 | 7 | 25 | 1 | 0 | 0 |

Funcionales: **3/5**. Certificados y correctos: 2. Falsos positivos: 1. Falsos negativos: 1.

Archivos generados:

- Calculator: `README.md`, `calculator.py`
- Temperature Converter: `README.md`, `converter.py`
- Password Generator: `README.md`, `passgen.py`
- Todo List: `README.md`, `todo.py`
- Inventory Manager: `README.md`, `inventory.py`

## Motor 0.3.1

| Proyecto | Resultado original del arnés | Independiente | Veredicto | Cobertura declarada | Duración (s) | Tokens in/out | Inferencias | Herramientas | Correcciones | Replanes | Debugger |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Calculator | SUCCESS_FIRST_ATTEMPT | todos pasan | certificado y funciona | 10/10 | 340 | 1888/1857 | 4 | 9 | 0 | 0 | 0 |
| Temperature Converter | FAILED_VALIDATION | todos pasan | certificado y funciona | 10/10 | 329 | 2536/1645 | 4 | 13 | 0 | 0 | 0 |
| Password Generator | FAILED_MODEL | fallan: length_and_categories, passwords_differ, digits_only, letters_only, zero_length_rejected | fallido y no funciona | 0/11 | 353 | 2512/1961 | 5 | 3 | 0 | 0 | 0 |
| Todo List | FAILED_MODEL | todos pasan | falso negativo (funciona) | 1/11 | 305 | 2827/1680 | 6 | 5 | 1 | 0 | 0 |
| Inventory Manager | FAILED_VALIDATION | fallan: total, modify_quantity, persisted | **falso positivo** | 11/11 | 646 | 5369/3278 | 8 | 48 | 3 | 0 | 1 |

Funcionales: **3/5**. Certificados y correctos: 2. Falsos positivos: 1. Falsos negativos: 1.

Archivos generados:

- Calculator: `README.md`, `calculator.py`
- Temperature Converter: `README.md`, `converter.py`
- Password Generator: `README.md`, `passgen.py`
- Todo List: `README.md`, `todo.py`
- Inventory Manager: `README.md`, `inventory.json`, `inventory.py`

## Qué fallan los proyectos

- **Temperature (0.3), falso positivo:** un valor no numérico produce traceback. QA probó las funciones y no la línea de comandos.
- **Inventory (0.3.1), falso positivo:** `set` y `total` no están implementados y el motor declaró 11/11. Un comando pedido se da por cumplido si sale con código 0, aunque no imprima ni cambie nada, y del README se ejecutan como máximo 3 comandos. El código que lo permite ya estaba en 0.3.
- **Todo (ambas), falso negativo:** el programa funciona, pero QA no puede escribir un valor esperado literal para una función que solo tiene efectos.
- **Password (ambas):** la misma limitación con salida aleatoria, y además el programa no pasa los chequeos.

## Prompts y planes

El prompt textual de cada proyecto está en `scripts/lib/projects.mjs` (Calculator, en `scripts/lib/calculator.mjs`). El contrato, el plan, los agentes que participaron y la conversación saneada de cada corrida están en `<serie>/<proyecto>/detail.json`, `events.json` y `transcript.json`.
