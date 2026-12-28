# Autocorrección

```mermaid
flowchart TD
  T[test falla] --> K{¿comparación de valores?}
  K -- no: crash o sintaxis --> D
  K -- sí --> V[validator independiente]
  V -- código --> D[diagnostician]
  V -- expectativa --> B1[BLOCKED: decide la persona]
  V -- entorno / arquitectura / dudoso --> B2[BLOCKED]
  D --> C[tarea correctiva] --> Dev[developer] --> R[regresión]
  R -- sigue --> Dbg[debugger: otra estrategia] --> R
  R -- sigue --> B3[BLOCKED: NO_PROGRESS]
  R -- verde --> Rev[reviewer] --> QA
```

| Clase | Cómo se detecta | Qué pasa |
|---|---|---|
| implementación | crash, sintaxis, o veredicto | corrección |
| expectativa | veredicto con confianza ≥ 0,7 | la persona: `disputeExpectation` y QA reescribe |
| validación | el test protegido no compila | vuelve a QA |
| entorno | suite UNSUPPORTED_ENVIRONMENT, o veredicto | BLOCKED |
| arquitectura | veredicto | BLOCKED (replanificar lo decide la persona) |
| proveedor | FAILED, timeout, respuesta inválida | reintento limitado |
| evidencia insuficiente | veredicto dudoso, revisión incompleta | BLOCKED / UNRESOLVED |

Las regresiones (un caso que pasaba y ahora no) quedan marcadas en el historial. Solo un test ligado al hallazgo, o un
veredicto de revisión sobre la revisión nueva, lo cierran.
