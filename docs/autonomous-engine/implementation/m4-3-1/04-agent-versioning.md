# Versiones de agentes

Una versión nueva cada vez que la definición difiere de la última; volver a una anterior también es una versión nueva
(mismo hash). Se crean en `Store.saveProfiles` y al invocar con `Provenance.invoke`. `ai_agent_profiles` sigue
guardando la última definición, como antes.

Consultas: `agentVersions`, `diffAgent` (campo por campo; en textos largos, las líneas que solo tiene cada lado),
`versionsUsed(executionId)` (una rama es una ejecución; cuenta solo lo propio), `executionsUsing(agente, versión)`.

Los prompts que el motor elige en tiempo de ejecución (desarrollador, especialistas web) no son parte de la
definición: quedan en `systemPromptHash`.
