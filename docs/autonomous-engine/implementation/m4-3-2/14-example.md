# Ejemplo de ejecución simulada

Generado con `node scripts/example-executor.mjs`. El proveedor es un guion: no se llamó a ningún modelo.

## Agente seleccionado

```json
{
  "agentId": "mate-architect",
  "role": "architect",
  "version": 1,
  "provider": "fake",
  "model": "simulated"
}
```

## Intervención humana

```json
{
  "action": "REPLAN",
  "scope": "REMAINING_EXECUTION",
  "instructions": "Utilizar PostgreSQL."
}
```

## Prompt efectivo, como quedó guardado

```
Requirement:
Guardar gastos. No utilizar sockets. password = [omitido]

Validation required: UNIT=UNKNOWN, INTEGRATION_IN_PROCESS=UNKNOWN, INTEGRATION_HTTP=NOT_REQUIRED, E2E=UNKNOWN, APPLICATION_START=UNKNOWN. Smoke level: IN_PROCESS.

Current revision: bd56a056b2449162cc3c59197d4685870d5ae7565b2d3f151a11ed134fbe7058

Rules of the engine:
- Read only: change no file.
- You cannot approve your own work or declare the execution finished.
- Answer only with JSON of the requested shape. State decisions with a short justification, not your reasoning.

Test environment. Available levels: UNIT, INTEGRATION_IN_PROCESS. Not available: INTEGRATION_HTTP, E2E.
Runners: unittest.
No sockets: never start a server or open a connection in a test. Test HTTP by calling the request handler in process, giving it an in-memory connection.
A test that needs something unavailable is recorded as UNSUPPORTED_ENVIRONMENT, never as passed, and if it is mandatory the work cannot be completed.

Budget left: 39 invocations, 8 corrections, 59 active minutes.

Files of the project: app.py

Order of precedence: 1) MateIDE's security, permission and validation rules, 2) the original requirements, 3) the instructions of the person, the latest first, 4) earlier technical decisions.
Instructions of the person:
- [REPLAN, REMAINING_EXECUTION] Utilizar PostgreSQL.
Technical decisions:
- decided: Persistencia. Usar MongoDB
```

## Snapshot

```json
{
  "invocationId": "ceeb349d-22de-487a-82b0-7757889268e2",
  "executionId": "77b77f56-c35a-45b6-ab78-a1f3f55bc446",
  "branchId": null,
  "checkpointId": null,
  "taskId": null,
  "agentId": "mate-architect",
  "agentVersion": 1,
  "agentDefinitionHash": "d1271db10c7c3ef4028c3602b347fb8cf1fc4fd41a10a42c4e77141226e36831",
  "promptTemplateHash": null,
  "effectivePromptHash": "f44ec819c88d9fc1ace0d57fc3794a2b99c7146affcee8e855b82b80774656b7",
  "systemPromptHash": "3ab35f6804c06ee6d1311c65ac8c5e965519c324dadda3ef2bbbcc35fc5fb315",
  "contextManifestHash": "a5f5edcb9933a8d35e1fcbae17f65259ba180af9280820445426de828aee81bb",
  "provider": "fake",
  "model": "simulated",
  "modelVersion": null,
  "generationParameters": {
    "temperature": 0
  },
  "toolsHash": "a97802f2854a7067b076eeb170c88603bf13bfc4eda540f1476e6dae54c377b2",
  "permissionsHash": "b260f09862779e49891b6c1d6fa2bf7603c32e8dd1f6ed30e05401c90049dc25",
  "providerConfigHash": "d1397b61d44fbc3c1b6818bb4f56ed126110bd7cd0089eeb0b0ed02223e30f6c",
  "validationPolicyHash": "0c5e261aba7af95fe423f98029a7c217e7bd4701bf62d7c26d1c432984521103",
  "sharedContractHash": null,
  "inputRevision": "bd56a056b2449162cc3c59197d4685870d5ae7565b2d3f151a11ed134fbe7058",
  "phase": "PLANNING",
  "createdAt": "2026-12-28T16:19:05.708Z",
  "outputRevision": "bd56a056b2449162cc3c59197d4685870d5ae7565b2d3f151a11ed134fbe7058",
  "responseHash": "8a5da0e06ec24f6d2c9136b1af2278114353087eb6b405bdf3d66dd13cbd1895",
  "usage": {
    "input": 642,
    "output": 80,
    "cacheRead": null,
    "cacheWrite": null,
    "turns": 1
  },
  "durationMs": 32,
  "outcome": "COMPLETED",
  "retention": "FULL_REDACTED",
  "interventionIds": [
    "e07865c6-b132-417f-a495-dababc27727b"
  ]
}
```

## Decisiones técnicas

```json
[
  {
    "title": "Persistencia",
    "decision": "Usar MongoDB",
    "status": "SUPERSEDED",
    "supersedesDecisionId": null
  },
  {
    "title": "Persistencia",
    "decision": "Usar PostgreSQL",
    "status": "PROPOSED",
    "supersedesDecisionId": null
  },
  {
    "title": "Persistencia",
    "decision": "PostgreSQL",
    "status": "HUMAN_APPROVED",
    "supersedesDecisionId": "fe9d3101-3708-4c31-b8c4-72511463ab50"
  }
]
```

## Eventos, en orden

```json
[
  {
    "seq": 12,
    "type": "invocation.started",
    "data": {
      "role": "architect",
      "provider": "fake",
      "model": "simulated",
      "attempt": 1
    }
  },
  {
    "seq": 13,
    "type": "context.prepared",
    "data": {
      "sections": [
        {
          "name": "requirement",
          "mandatory": true,
          "included": true,
          "tokens": 24
        },
        {
          "name": "validation",
          "mandatory": true,
          "included": true,
          "tokens": 51
        },
        {
          "name": "revision",
          "mandatory": true,
          "included": true,
          "tokens": 26
        },
        {
          "name": "policy",
          "mandatory": true,
          "included": true,
          "tokens": 73
        },
        {
          "name": "sandbox",
          "mandatory": true,
          "included": true,
          "tokens": 133
        },
        {
          "name": "budget",
          "mandatory": true,
          "included": true,
          "tokens": 20
        },
        {
          "name": "references",
          "mandatory": false,
          "included": true,
          "tokens": 9
        },
        {
          "name": "instructions",
          "mandatory": true,
          "included": true,
          "tokens": 104
        }
      ],
      "limitTokens": 50000
    }
  },
  {
    "seq": 14,
    "type": "prompt.prepared",
    "data": {
      "promptHash": "f44ec819c88d9fc1ace0d57fc3794a2b99c7146affcee8e855b82b80774656b7",
      "characters": 1410,
      "estimatedTokens": 441,
      "source": "estimated",
      "retention": "FULL_REDACTED"
    }
  },
  {
    "seq": 15,
    "type": "provider.started",
    "data": {
      "provider": "fake",
      "external": false
    }
  },
  {
    "seq": 16,
    "type": "usage.updated",
    "data": {
      "source": "observed",
      "inputTokens": 642,
      "outputTokens": 80,
      "cacheReadTokens": null
    }
  },
  {
    "seq": 17,
    "type": "decision.recorded",
    "data": {
      "decisionId": "980fbbf1-6f89-4b9d-a852-f07e4c463712",
      "category": "DATABASE",
      "status": "PROPOSED"
    }
  },
  {
    "seq": 18,
    "type": "invocation.completed",
    "data": {
      "code": null,
      "changedFiles": [],
      "violations": [],
      "resetsAt": null
    }
  }
]
```

## Consumo (simulado)

```json
{
  "input": 642,
  "output": 80,
  "cacheRead": null,
  "cacheWrite": null,
  "turns": 1
}
```

## Revisiones

```json
{
  "input": "bd56a056b2449162cc3c59197d4685870d5ae7565b2d3f151a11ed134fbe7058",
  "output": "bd56a056b2449162cc3c59197d4685870d5ae7565b2d3f151a11ed134fbe7058"
}
```

## Resultado

```json
{
  "status": "COMPLETED",
  "code": null,
  "detail": "",
  "invocationId": "ceeb349d-22de-487a-82b0-7757889268e2",
  "output": {
    "summary": "Esquema relacional.",
    "decisions": [
      {
        "category": "DATABASE",
        "title": "Persistencia",
        "decision": "Usar PostgreSQL",
        "rationale": "Indicado por la persona."
      }
    ]
  },
  "changedFiles": [],
  "violations": [],
  "decisionIds": [
    "980fbbf1-6f89-4b9d-a852-f07e4c463712"
  ],
  "resetsAt": null,
  "stagingPath": null,
  "reused": false
}
```
