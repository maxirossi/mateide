# Reproducir

Requiere Linux con el sandbox del proyecto disponible y Node >= 22.18. No usa red, modelos ni claves.

```sh
npm run typecheck
npm test                      # incluye test:workflow y test:governance
npm run build
npm run benchmark:governance  # escribe artifacts/benchmark-governance/
node scripts/check-migration.mjs <copia de ai.sqlite>
```

El benchmark verifica además la integridad de la evidencia en los escenarios 3, 4, 5, 25, 27 y 40.
