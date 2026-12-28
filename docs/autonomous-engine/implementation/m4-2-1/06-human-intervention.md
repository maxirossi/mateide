# Intervención humana (`checkpoints.ts`)

| Acción | Efecto |
|---|---|
| PAUSE / RESUME | cambia el estado |
| APPROVE | acepta un criterio humano |
| OVERRIDE | acepta un hallazgo |
| REJECT / RETRY | anula revisión, QA, tests y aprobaciones; al reanudar se vuelve a testear |
| REPLAN | además vuelve a `PLANNING` |
| FORK | crea una ejecución derivada |

Requieren un autor humano; las que anulan evidencia, ejecución detenida. La acción y su registro van en una transacción. Las instrucciones se enmascaran.

**Límites:** el autor es un texto: la garantía real es que ningún agente tiene acceso a estas operaciones. Las instrucciones todavía no llegan a ningún prompt. Un replan no puede quitar suites que ya corrieron (G4). Los hallazgos ya verificados no se reabren solos.
