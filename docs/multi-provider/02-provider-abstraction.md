# Abstracción de proveedores (`providers/types.ts`)

- `AIProvider`: `detect`, `getCapabilities`, `listModels`, `validateConfiguration`.
- `AgentExecutionProvider`: `execute(request, signal)` devuelve eventos `execution.*`.
- `InferenceProvider` (`ollama.ts`): lo que el motor usa para pedir una respuesta. Claude también lo implementa.

Un proveedor con `execute` es un runtime con herramientas de archivos; sin él, MateIDE ejecuta las herramientas.
Implementaciones: `ClaudeCodeProvider` y `OllamaExecutionProvider`. No hay una clase `FakeExecutionProvider`: las pruebas
usan objetos falsos de `InferenceProvider` y el CLI simulado `scripts/fixtures/fake-claude.mjs`, que recorre el código real.

Ruteo: cada agente hereda el proveedor de la ejecución salvo que el proyecto le asigne otro. No hay cambio automático de
proveedor; si falta, la ejecución queda `blocked`.
