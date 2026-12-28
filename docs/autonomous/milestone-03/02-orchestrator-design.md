# 02 — Orquestación dinámica

El orquestador es código determinista (`engine.ts`): ningún modelo decide el flujo, los permisos ni el resultado.

```mermaid
flowchart TD
  P[Prompt] --> C[Contrato de requisitos inmutable]
  C --> PL[Mate Planner] --> D[Mate Developer: una tarea]
  D --> V{Validación por compuertas}
  V -- hallazgo --> N{nextStep según memoria}
  N -- primera vez --> D
  N -- repetido / regresión --> DB[Mate Debugger: diagnóstico] --> D
  N -- persiste --> R[Planner: otro enfoque] --> D
  V -- sin hallazgos --> RV[Mate Reviewer]
  RV -- cita una línea --> D
  RV -- sin objeciones --> F[Regresión final] --> OK[completed]
  N -- sin más estrategias o presupuesto --> X[failed con diagnóstico]
```

## Compuertas

Archivos, sintaxis, código vacío o dependencias externas, pruebas de QA escritas sin ver el código, ejecución del programa y comandos pedidos, documentación y regresión final. Un proyecto solo se declara completo si todos los requisitos tienen evidencia.

## Estrategias ante un problema

`targeted correction` → reescritura de la función → reescritura del módulo → requisito reducido → plan nuevo. La cuenta es por huella del problema (compuerta, código, archivo y símbolo; el mensaje no participa). Se emite `agent.selected` con la estrategia y el motivo.

## Límites

8 tareas, 5 intentos por tarea, 12 correcciones (16 en perfil extendido), 40 inferencias (60), 150 llamadas a herramientas, 30 minutos.
