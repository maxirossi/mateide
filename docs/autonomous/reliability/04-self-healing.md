# 04 · Auto-corrección

Código: `Engine.converge`, `correct` y `propose`.

## Ciclo

1. Validar todo.
2. Tomar **un** problema (el del gate más temprano).
3. Crear o reabrir su tarea correctiva (`fix-…`), con requisito y archivo.
4. Una inferencia enfocada: requisito, archivo actual, error real, firmas de otros archivos, intentos previos. La respuesta es el archivo en un bloque de código, sin JSON.
5. Aplicar por `write_file` (permisos y auditoría de siempre) y volver a validar todo.
6. Cuando no queda ningún problema, revisión independiente y regresión final.

## Estrategias, por problema

1. Corrección puntual.
2. Reescribir solo la función afectada (se empalma por las líneas de `ast`).
3. Reescribir el módulo sin mostrarle la versión rota.
4. Descomponer: pedir solo la parte mínima del error.
5. Replanificar: el planner propone otro camino.

Después de cinco intentos sin mejora: `no_progress`. Tope global: 12 correcciones (16 en perfil extendido).

## Progreso y puntos de control

`ai_progress` guarda hashes de archivos, requisitos, tests, errores de sintaxis, huellas de fallas, estrategia e intentos sin avance. «Mejorar» es: menos errores de sintaxis, más requisitos aprobados, más tests aprobados o menos problemas. Cambiar un comentario no cuenta.

- Si una corrección empeora (rompe la sintaxis o pierde requisitos) se restaura el archivo anterior.
- Una versión ya probada no se vuelve a escribir (evita oscilaciones).
- Si alguien cambió un archivo durante la corrida, no se lo pisa (`workspace_changed`).

## Revisor independiente

Se consulta solo cuando todos los gates pasan. Puede aprobar o pedir correcciones. Un rechazo cuenta únicamente si cita textualmente una línea de un archivo y propone una tarea correctiva para un requisito del contrato; si no, se registra y no anula las verificaciones ejecutadas. Tres rechazos accionables → `review_rejected`.

## Proyectos con código existente

Si un proyecto creado por MateIDE ya tiene código que no es de plantilla, no se replanifica ni se regenera: se valida primero y se corrige solo lo que falla.
