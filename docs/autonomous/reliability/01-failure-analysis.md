# 01 · Análisis de fallas (milestone 0.1)

Fuente: las bases `ai.sqlite` de 16 ejecuciones reales (12 con `llama3.2:latest`, 4 con `llama3:latest`), leídas con un script de solo lectura. La copia de la evidencia queda en `artifacts/reliability/milestone-0.1/` (fuera de git).

## Resultado observado

| Modelo | Corridas | `completed` | Completadas de verdad | Falsos positivos |
| --- | --- | --- | --- | --- |
| llama3.2 (3B) | 12 | 0 | 0 | 0 |
| llama3 (8B) | 4 | 2 | 0 | **2** |

Las dos ejecuciones que terminaron como exitosas estaban incompletas:

1. El programa terminaba con traceback al cerrarse la entrada estándar.
2. `calculator.py` tenía `if __name__ == "__main__": pass` (sin CLI), el README seguía siendo la plantilla y `src/main.py` no se había tocado.

## Clasificación

| Categoría | Evidencia | Responsable |
| --- | --- | --- |
| **Decisión de finalización incorrecta** | Los dos `completed`. El éxito dependía solo de los tests de funciones. | Runtime |
| **Cobertura de requisitos ausente** | `requirementCriteria` descartaba las oraciones que nombraban un archivo o el README: se perdían el requisito de CLI y el de documentación. | Runtime |
| **Aserciones de QA débiles** | QA veía la implementación y podía copiar su comportamiento; en llama3.2, `assert False` y asserts triviales. | Runtime y modelo |
| **Defecto del runtime** | El planner listaba `AGENTS.md` (protegido) como entregable → `no_progress` inevitable. Ya corregido en 0.1. | Runtime |
| **Errores de sintaxis** | llama3.2: paréntesis y strings sin cerrar en al menos 5 corridas. | Modelo, agravado por pedir código dentro de JSON |
| **Salida estructurada inválida** | llama3.2 en QA: 6 corridas terminaron en `invalid_model_responses`. llama3: criterios sin test. | Modelo |
| **Llamadas a herramientas inválidas** | Carpetas `calculator/` inventadas como archivo esperado; archivos vacíos. | Modelo |
| **Descomposición incorrecta** | Planner con criterios de `os.listdir` y pasos de «escribir tests». Mitigado en 0.1. | Modelo |
| **Truncamiento** | Una sola respuesta llegó al límite de 1536 tokens. No fue causa principal. | — |
| **Prompts de corrección ineficaces** | La corrección reenviaba todo el pedido y todos los archivos, pidiendo reescribir en JSON. | Runtime |
| **Estrategia fallida repetida** | Mismo prompt y misma estrategia hasta agotar 3 intentos. | Runtime |

## Conclusión

No todo era limitación del modelo. Los dos fallos más graves (éxitos falsos) eran del motor: decidía «terminado» sin verificar CLI, documentación ni cobertura del pedido. Los cambios de 0.2 apuntan ahí primero (documentos 02 a 04).
