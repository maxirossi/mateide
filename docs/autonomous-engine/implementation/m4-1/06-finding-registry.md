# Registro de hallazgos (`src/autonomous/findings.ts`)

```mermaid
stateDiagram-v2
  [*] --> DETECTED
  DETECTED --> INVESTIGATING: asignar
  INVESTIGATING --> CORRECTED: lo declara el agente
  CORRECTED --> VERIFIED: motor con evidencia
  VERIFIED --> DETECTED: reaparece
  DETECTED --> ACCEPTED: persona con motivo
  DETECTED --> FALSE_POSITIVE: persona con motivo
  DETECTED --> UNRESOLVED
```

- Huella: `code` o mensaje sin números, más criterio y archivo. No incluye la fuente, así que test y revisión se unen.
- Severidad: se conserva la mayor. Bloquean `medium` o más.
- `VERIFIED` exige test verde (con al menos uno aprobado) o gate aprobado, sobre la revisión actual y distinta de la del hallazgo. No hay vía humana: una persona usa `ACCEPTED`.
- Nada se borra; cada cambio queda en el historial con actor y motivo.

**Límites:** una suite verde no prueba que ese problema quedó resuelto (M4.2: test que falle antes y pase después). La huella por mensaje puede separar un mismo problema redactado distinto. Los hallazgos de una revisión todavía no se cargan solos en el registro.
