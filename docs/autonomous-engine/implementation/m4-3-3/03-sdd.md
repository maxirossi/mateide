# Flujo por especificación

`sdd: "full"`: análisis → arquitectura → plan → tests de aceptación (QA) → implementación → tests → revisión → QA →
gates. `"light"` omite análisis y arquitectura. `"auto"` (por defecto) los omite en pedidos cortos (hasta 200
caracteres y dos frases).

- El análisis separa EXPLICIT, INFERRED, ASSUMPTION y CONSTRAINT. **EXPLICIT o CONSTRAINT solo si la cita está en el
  requisito**; si no, el motor lo degrada a INFERRED y deja de ser obligatorio.
- Cada requisito obligatorio necesita un criterio obligatorio con su mismo id; si falta, el plan se rechaza.
- Una pregunta bloqueante detiene todo antes de implementar.
- Las decisiones de agentes se adoptan solas, salvo que contradigan una de la persona (mismo tema): quedan propuestas y
  la ejecución no puede completarse hasta que la persona resuelva.

La detección de contradicción es por categoría y título iguales: una decisión equivalente con otro título no se detecta.
