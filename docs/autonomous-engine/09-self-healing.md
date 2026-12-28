# Self-healing (PROPOSED sobre lógica existente)

```mermaid
flowchart TD
  D[Detectar] --> C[Clasificar] --> F{fingerprint ya visto?}
  F -- no --> A[Asignar] --> X[Corregir en sesión acotada]
  F -- si, 2a vez --> G[Debugger con historial] --> X
  F -- si, 3a vez --> H[Escalar al usuario]
  X --> R[Revisión nueva del código] --> T[Regresión completa]
  T -- rojo --> K{mejoró?}
  K -- no --> B[Restaurar mejor checkpoint] --> C
  K -- si --> C
  T -- verde --> V[Revisión de nuevo] --> Q[QA] --> Z[VERIFIED]
```

| Tipo | Detector | Responsable |
|---|---|---|
| test o build | motor | autor del archivo según las invocaciones |
| criterio no cumplido | revisor / QA | dueño de la tarea |
| alcance o seguridad | gates | autor |
| entorno | preflight | usuario |

Reutiliza: `fingerprint` (`gates.ts`), `ai_memory`, checkpoints y `restoreBest`, `nextStep`, `diagnose`.

Anti-bucle (**VERIFIED**, valores de `DEFAULT_LIMITS`): 5 intentos por problema, 12 correcciones, corte a 20 min sin progreso, 3 respuestas inválidas. **PROPOSED** para Claude: 3 / 8 / 30 min, por la cuota.

Un hallazgo pasa a `VERIFIED` solo con: test que falla en la revisión anterior y pasa en la nueva, o, si no es testeable, comprobación del motor o confirmación humana. La palabra del agente lo deja en `CORRECTED`.

Escalar solo ante: permiso, billing, entorno, requisito ambiguo o contradictorio, o límites agotados. La pregunta incluye qué se intentó.
