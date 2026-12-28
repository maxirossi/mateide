# Snapshot de invocación

Antes: `invocationId, executionId, branchId, checkpointId, taskId, agentId, agentVersion, agentDefinitionHash,
promptTemplateHash, effectivePromptHash, systemPromptHash, contextManifestHash, provider, model,
generationParameters, toolsHash, permissionsHash, providerConfigHash, validationPolicyHash, sharedContractHash,
inputRevision, phase, createdAt`.

Después: `outputRevision, responseHash, usage, durationMs, outcome, modelVersion`.

- `null` = el proveedor o quien invoca no lo sabe. `[]` en herramientas = se sabe que no hay.
- `modelVersion` solo se completa si el proveedor lo informa.
- `checkpointId`: el último de la ejecución; en una rama recién creada, el del que nació.
- El manifiesto lista archivos, instrucciones y decisiones incorporadas.
- Cerrado el `outcome`, la fila no cambia. Antes de cerrarlo solo cambian los campos "después".
- Si el proceso muere, el snapshot queda sin `outcome` y la invocación la reconcilia el ledger.

Lo registrado es lo que MateIDE entrega al adaptador del proveedor. Lo que el adaptador o el modelo agreguen por su
cuenta (su propio system prompt, serialización del schema, flags) no se conoce ni se inventa.
