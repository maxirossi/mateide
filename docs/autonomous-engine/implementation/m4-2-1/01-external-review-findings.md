# Hallazgos externos: antes y después

Reproducidos contra una copia del código de M4.2 antes de cambiarlo.

| Escenario | Antes | Después |
|---|---|---|
| A y B; suite protegida solo de A; revisor solo A; `testRef` inventados; smoke unitario | `passed: true`, 10 gates | rechazado: G1, G4, G5, G6, G10 |
| R1 fallan A y B; R2 solo pasa A | **A y B `VERIFIED`** | A `VERIFIED`, B `DETECTED` |
| 8 h en pausa | 480 minutos consumidos | 0 |

La causa del segundo: `verifyByTests` probaba cada hallazgo contra cualquier suite verde que antes hubiera estado roja.
