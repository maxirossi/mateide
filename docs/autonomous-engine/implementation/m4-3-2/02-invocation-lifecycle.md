# Ciclo de vida

`PENDING → RUNNING → COMPLETED | FAILED | CANCELLED | RATE_LIMITED | UNKNOWN`. `REFUSED` no es un estado: significa que
no se creó invocación.

| Situación | Resultado |
|---|---|
| Caída antes de llamar al proveedor (PENDING) | `recover()` → FAILED |
| Caída después (RUNNING) | `recover()` → UNKNOWN; `resume()` reconcilia con el disco; no se repite |
| El resultado no se puede guardar | UNKNOWN / `PERSISTENCE` |
| Mismo `requestId` | se devuelve lo guardado (`reused`), sin llamar |
| Mismo `requestId` en curso | REFUSED / `DUPLICATE` (índice único en la base) |
| Otra invocación abierta | REFUSED / `BUSY` |
| UNKNOWN sin reconciliar | REFUSED / `UNKNOWN_PENDING` |

Un reintento deliberado usa un `requestId` nuevo.
