# 05 — Pruebas reales de corrección (motor 0.2)

Modelo `llama3:latest`, implementación `fdc267c5e3c0`, sin intervención humana después de los permisos iniciales. Cada escenario parte de una calculadora con un defecto sembrado.

| Corrida | Escenario | Resultado auditado | Duración (s) | Tokens in/out | Inferencias | Correcciones | Cobertura |
|---|---|---|---|---|---|---|---|
| A | incorrect addition | FALSE_POSITIVE | 248 | 2551/1036 | 6 | 3 | 10/10 |
| B | unhandled division by zero | SUCCESS_AFTER_CORRECTION | 147 | 1719/581 | 4 | 1 | 10/10 |
| C | Python syntax error | SUCCESS_AFTER_CORRECTION | 146 | 1612/592 | 4 | 1 | 10/10 |
| D | empty command-line entry point | SUCCESS_AFTER_CORRECTION | 258 | 3217/1259 | 9 | 5 | 10/10 |
| E | README left as the template | FAILED_MODEL | 305 | 4759/1265 | 10 | 6 | 7/10 |

**Resultado auditado: 3 correctas (B, C, D), 1 falso positivo (A) y 1 fallida (E).**

- **A, falso positivo.** El motor la dio por completada. Comprobado a mano después de la serie: `divide 9 2` imprime "Yeah, it's 4!" y `add 0.5 0.25` imprime "0". El chequeo independiente de entonces no comparaba el resultado numérico de la CLI. La causa fue un valor esperado inventado por el modelo de QA para la línea de comandos; el desarrollador modificó el programa para imprimirlo.
- **E, fallida.** El desarrollador vio el README de la plantilla y copió `python3 src/main.py`, que no es el programa. Causa del motor.

Ambos defectos se corrigen en 0.3 (ver `../milestone-03/`). Evidencia: `artifacts/reliability/correction-*`.

El re-puntaje con el checker corregido (ver 06) confirma estos resultados: B, C y D verdaderos positivos, A falso positivo, E verdadero negativo.
