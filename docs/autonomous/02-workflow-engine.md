# Workflow

```mermaid
sequenceDiagram
  participant U as Persona
  participant E as Engine
  participant P as Planner
  participant D as Developer
  participant Q as QA
  U->>E: requerimiento, carpeta vacía, modelo
  E->>P: plan estructurado
  P-->>E: tareas (validadas y normalizadas)
  loop por tarea, máx. 3 intentos
    E->>D: tarea + criterios + archivos + fallas
    D-->>E: acciones
    E->>U: permiso (si falta)
    E->>E: ejecuta, verifica archivos y sintaxis
    E->>Q: implementación (solo la primera vez)
    Q-->>E: cuerpos de tests
    E->>E: corre tests aislados y captura la evidencia
  end
  E->>E: regresión final
  E-->>U: resultado e informe
```

## Estados

```mermaid
stateDiagram-v2
  [*] --> created
  created --> planning
  planning --> running
  running --> waiting_permission
  waiting_permission --> running
  running --> paused
  paused --> running
  running --> validating
  validating --> completed
  validating --> running: regresión
  running --> failed
  running --> blocked
  running --> cancelled
  running --> interrupted
  interrupted --> running: reanudación explícita
```

Tareas: `pending → ready → assigned → running → awaiting_qa → passed`, con `retrying`, `waiting_permission`, `failed`, `blocked` y `cancelled`. Toda transición pasa por `machine.ts`; una no listada lanza un error. La única excepción es la recuperación de una ejecución interrumpida (`Store.requeueInterrupted`).

## Límites por defecto

| Límite | Valor |
|---|---|
| Tareas | 8 |
| Intentos de desarrollo por tarea | 3 |
| Peticiones al modelo | 40 |
| Llamadas a herramientas | 50 |
| Tiempo total (sin contar esperas de permisos ni pausas) | 30 min |
| Comando | 30 s |
| Respuestas inválidas seguidas | 3 |
| Tokens | 50.000 |
| Inferencias simultáneas | 1 |
| Parámetros | `num_ctx` 4096, `num_thread` 8, `temperature` 0.1, `num_predict` 1536 |

La temperatura sube en los reintentos para no repetir la misma respuesta.

## Sin progreso

Se detiene si el desarrollador deja los mismos archivos que en un intento fallido, si la misma falla se repite tres veces o si se agotan los límites.

## Éxito

`completed` exige: todas las tareas aprobadas, archivos requeridos presentes y no vacíos, al menos un test ejecutado, y la regresión final sin fallas, errores ni tests salteados. La opinión del modelo no interviene.

## Pausa, cancelación y reinicio

La pausa se aplica en el siguiente punto seguro. La cancelación aborta la petición HTTP y mata el grupo de procesos. Al reiniciar la app, las ejecuciones abiertas quedan `interrupted`; las herramientas en curso quedan `unknown` y no se repiten. La reanudación la pide la persona.
