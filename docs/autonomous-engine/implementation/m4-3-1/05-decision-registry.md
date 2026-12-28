# Registro de decisiones

La fila de `ai_decisions` no se edita. El estado es el último evento visible, y `SUPERSEDED` se deduce de que exista un
reemplazo aprobado.

| Desde | Puede pasar a | Quién |
|---|---|---|
| (nueva, de un agente) | PROPOSED | agente e invocación tomados del registro |
| (nueva, humana) | HUMAN_APPROVED | persona |
| PROPOSED | AUTO_APPROVED | motor |
| PROPOSED, AUTO_APPROVED | HUMAN_APPROVED | persona |
| PROPOSED, AUTO_APPROVED, HUMAN_APPROVED | REJECTED | persona |

Un agente no puede reemplazar algo que una persona tocó, tampoco si la persona lo confirmó después de la propuesta.
Se guarda una justificación resumida (2000 caracteres); no se pide razonamiento privado del modelo.

Una rama ve las decisiones y estados del padre hasta el fork. Rechazar o reemplazar en la rama no cambia al padre.
