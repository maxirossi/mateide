# Intervención humana

1. `pauseRun` → se hace efectiva entre pasos (o corta la llamada con `now`).
2. `impact(decisión)`: tareas que la decisión nombra, la que la tomó, las que tocan sus archivos, y sus dependientes.
3. `intervene`: rechaza o reemplaza la decisión, anula la evidencia y marca esas tareas para rehacer.
4. `resumeRun`: testea, rehace solo lo afectado y sigue.

`branch` hace lo mismo en una copia desde el último checkpoint; el original no se toca. La copia necesita sus propios
permisos.

```mermaid
flowchart LR
  A[t1..t17] --> P[pausa en t18] --> I[reemplaza decisión de t15]
  I --> O[misma ejecución: rehace t15 y t16]
  I --> R[rama: copia del checkpoint, rehace t15 y t16]
```

## Límites
- "Rehacer" no revierte archivos: el developer parte de lo que hay.
- Las dependencias que el plan y la decisión no declaran no se detectan.
- Elegir un checkpoint anterior al último en `branch` pierde el trabajo posterior a él.
- Los tests protegidos no se reescriben por cambiar una decisión (solo si cambian sus criterios al replanificar).
