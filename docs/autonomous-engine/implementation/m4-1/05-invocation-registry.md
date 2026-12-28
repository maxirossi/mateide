# Registro de invocaciones (`src/autonomous/ledger.ts`)

```mermaid
stateDiagram-v2
  [*] --> PENDING: begin (antes del proveedor)
  PENDING --> RUNNING
  RUNNING --> COMPLETED
  RUNNING --> FAILED
  RUNNING --> CANCELLED
  RUNNING --> RATE_LIMITED
  PENDING --> UNKNOWN: reinicio
  RUNNING --> UNKNOWN: reinicio o workspace ilegible
```

- `invoke()` registra, llama y cierra; rehashea aunque la llamada falle.
- `UNKNOWN` bloquea repetir el mismo trabajo (ejecución, tarea, rol) hasta `reconcile()`, que compara el disco con la revisión de entrada.
- Errores y declaraciones se enmascaran con `redact` y se truncan.
- Revisión y QA: exigen invocación `COMPLETED` del rol, sin cambios en el workspace y sin autoría previa (mismo agente o sesión).
- La aprobación la calcula el motor a partir de los veredictos; el agente no tiene dónde declararla.

**Límites:** un cambio hecho a mano durante una invocación se le atribuye a ese agente. Todavía nada en el motor llama a `invoke`.

## Ejemplos reales (salida de los módulos con un proveedor simulado)

### Revisión
```json
{
  "revisionId": "1fddae65428b404b57a6e243aa8c896cee8cc26fa59831d77ad40773d139905c",
  "sourceHash": "fc08ab79c0e6e90a6a0ce098db9fe760cba69643eb70db00c841853b45c33d8e",
  "testHash": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "configurationHash": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "validationPolicyHash": "4b2396158ea3f5e6c951e43aa1ae870cde2edd38fec7b5b47bc292163b13e048",
  "createdAt": "2026-12-28T14:15:52.233Z",
  "entries": [
    {
      "path": "app.py",
      "category": "source",
      "type": "file",
      "hash": "cc42155088fca5730758db72b2a5bca33112a941dfaa2d43098ec422ce4ea213",
      "executable": false
    }
  ]
}
```

### Invocación
```json
{
  "invocationId": "bdff27af-270e-4348-903b-b31e44e3a693",
  "executionId": "exec-ejemplo",
  "taskId": null,
  "agentId": "mate-developer",
  "role": "developer",
  "provider": "simulado",
  "model": "m",
  "attempt": 1,
  "status": "COMPLETED",
  "inputRevision": "1fddae65428b404b57a6e243aa8c896cee8cc26fa59831d77ad40773d139905c",
  "outputRevision": "6bf1f4d2ef56c11e431266e7970dc6bdd1bfbe5787f7537d6bbe99cde30ce0ca",
  "sessionId": "sesion-simulada",
  "startedAt": "2026-12-28T14:15:52.235Z",
  "endedAt": "2026-12-28T14:15:52.236Z",
  "usage": {
    "input": 10,
    "output": 5,
    "cacheRead": 0,
    "cacheWrite": 0,
    "turns": 1
  },
  "error": null,
  "reconciledAt": null
}
```

### Hallazgo
```json
{
  "id": "7a2a48e6-dce0-46b0-a1a6-896d5066801f",
  "executionId": "exec-ejemplo",
  "fingerprint": "607bb105509f438a",
  "source": "review",
  "severity": "medium",
  "blocking": true,
  "criterion": null,
  "message": "No valida la entrada",
  "file": "app.py",
  "line": null,
  "foundAtRevision": "6bf1f4d2ef56c11e431266e7970dc6bdd1bfbe5787f7537d6bbe99cde30ce0ca",
  "assignedTo": null,
  "status": "DETECTED",
  "createdAt": "2026-12-28T14:15:52.236Z",
  "updatedAt": "2026-12-28T14:15:52.236Z",
  "resolution": null,
  "verificationEvidence": null,
  "reappearances": 0
}
```

### Respuesta que intenta fijar su estado
```json
{
  "ok": false,
  "error": "$.status is not something an agent may set"
}
```
