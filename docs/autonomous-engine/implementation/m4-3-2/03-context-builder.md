# Contexto

Obligatorio (entra entero o no se invoca): requisito, criterios, contrato de validación, tarea, revisión, reglas del
motor, capacidades, presupuesto, hallazgos, resultados de tests (QA, reviewer, debugger), instrucciones y decisiones,
y los archivos pegados cuando el proveedor no tiene herramientas.

Opcional (entra entero o se lista como omitido): dependencias y lista de archivos.

La definición del agente va como system prompt. No se envía historial de la ejecución.

Límite: `maxContextTokens` del pedido o del executor, nunca mayor que el del proveedor. La estimación es por caracteres
(3.2 por token), no un tokenizador. Si no entra: `CONTEXT_TOO_LARGE` con tokens necesarios, límite y secciones. Las
secciones incluidas y omitidas quedan en el manifiesto del snapshot y en `context.prepared`.
