# 03 · Gates de validación

Código: `src/autonomous/gates.ts` (juicios puros) y `Engine.validate` en `engine.ts` (ejecución). Ningún modelo decide el resultado. Todos los gates se corren de nuevo después de cada corrección.

| Gate | Qué exige |
| --- | --- |
| 1 · Archivos | Los esperados por el plan y por el contrato existen y no están vacíos. |
| 2 · Sintaxis | `ast.parse` de cada `.py`, con línea y mensaje. Si falla, no se evalúa nada más. |
| 3 · Implementación | Sin funciones que solo tienen `pass`, `...` o `NotImplementedError` (se excluyen abstractas y `Protocol`); sin bloque `__main__` vacío; sin imports fuera de la stdlib si el pedido lo exige. |
| 4 · Funcional | Un test independiente por requisito de comportamiento, ejecutado en el sandbox. Cero tests nunca es éxito. |
| 5 · CLI | Hay un punto de entrada real y el comando documentado termina con código 0, sin traceback, con salida, y con el valor esperado. |
| 6 · Documentación | README propio (no la plantilla); con instrucciones, un comando con argumentos que apunte a archivos que existen y que se ejecuta. |
| 7 · Regresión final | Todo lo anterior otra vez desde los archivos en disco, los 10 requisitos en `passed`, y los tests sin alterar (hash). |

## Decisiones

- **QA a ciegas**: recibe las firmas de las funciones, no sus cuerpos, así no puede copiar un comportamiento equivocado al valor esperado.
- **«Manejar con gracia»**: si el requisito no nombra una excepción, la aserción la escribe el motor: vale `ValueError`, una excepción propia o un retorno normal; un `ZeroDivisionError` crudo no. La llamada tiene que usar 0.
- **Salida esperada de la CLI**: QA la decide a partir del pedido y del comando, sin ver el código. Un valor que repite un argumento se descarta. Si QA responde vacío, solo se exige que corra y muestre algo.
- **Comandos del README**: solo `python`/`python3 archivo.py args`, sin metacaracteres de shell ni marcadores como `<a>`. Se ejecutan como lista de argumentos, sin shell, con el permiso `process.python`, dentro de Landlock + seccomp.

## Límites

- Un solo ejemplo de CLI con valor esperado: no prueba todas las operaciones por línea de comandos (las funciones sí se prueban todas).
- Un valor esperado mal calculado por el modelo produce un falso negativo, no un falso positivo.
- Solo proyectos Python.
