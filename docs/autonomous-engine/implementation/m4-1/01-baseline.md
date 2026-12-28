# Línea de base

- Commit: `7aa3bb6497a1f291c65f2f4b5eeaa4317ea0e105`, rama `main`.
- Cambios previos: solo `docs/autonomous-engine/` sin seguimiento (la investigación). No se revirtió nada.
- Node 24.21.0, Linux 7.0.0-44.

| Verificación | Antes | Después |
|---|---|---|
| `npm test` | 0, 428 líneas `ok` | 0, 451 |
| `tsc --noEmit` | 0 | 0 |
| `npm run build` | 0 | 0 |

## Discrepancias entre documentos y código
| Documento | Decía | Realidad | Resolución |
|---|---|---|---|
| 06 | `Revision` es un string | se necesitan cuatro hashes | objeto con `revisionId` (03) |
| 12 | cinco tablas; sin `base_revision` | hacen falta ocho tablas | 04 |
| 13 | reglas TCP de Landlock como opción | filtran puertos, no direcciones | descartada (02) |
| 09 | `VERIFIED` exige test que falle antes y pase después | exige evidencia verde de una revisión posterior | más débil; pendiente M4.2 |
| 04 | módulos nuevos sin `ledger` ni `contracts` | se agregaron | 04 actualizado aquí |
| (código) | — | el respaldo previo a migrar copiaba la base sin vaciar el WAL: podía quedar incompleto | corregido |
