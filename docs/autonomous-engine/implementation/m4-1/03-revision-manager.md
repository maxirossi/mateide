# Revisiones (`src/autonomous/revision.ts`)

`snapshot(root, policy)` → `{ revisionId, sourceHash, testHash, configurationHash, validationPolicyHash, createdAt, entries }`. `compare(a, b)` → `added, modified, deleted, unchanged`, solo sobre código, tests y configuración.

```mermaid
flowchart LR
  W[Workspace] --> S[snapshot]
  S --> P["código · tests · configuración"] --> H[4 hashes] --> ID[revisionId]
  POL[política] --> H
  S -. se listan, no invalidan .-> O["artefactos · logs · evidencias"]
  S -. no se leen .-> I[".git · .mateide"]
```

## Política
- Determinismo: rutas relativas con `/`, orden por bytes UTF-8, cada línea como JSON (sin ambigüedad de separadores). `createdAt` no entra en el id.
- Las rutas **no** se normalizan a NFC: en Linux dos nombres distintos podrían colisionar.
- Permisos: cuenta el bit de ejecución y setuid/setgid.
- Enlaces: se guarda el texto del enlace, nunca se sigue; si apunta afuera queda `outside: true`. Apertura con `O_NOFOLLOW`.
- Tuberías y sockets: se listan sin abrirlos.
- Un archivo con extensión de código **siempre** cuenta, aunque esté en `logs/` o `artifacts/`: no se puede esconder código ahí. Excepción: `__pycache__/*.pyc`.
- Dependencias instaladas (`node_modules`, `venv`, `vendor`) y `.claude/` cuentan como configuración.
- Más de 20.000 archivos: falla, no devuelve un parcial.
- No usa Git y no escribe nada.

## Límites
- La clasificación es por convención de nombres. Un producto cuyo código dependa de datos en `data/` no invalidaría al cambiar esos datos.
- No hay instantánea atómica: si algo escribe mientras se hashea, el resultado puede mezclar estados.
- Las carpetas vacías no cuentan.
- Cada revisión guarda su manifiesto completo en la base; con muchas dependencias crece.
