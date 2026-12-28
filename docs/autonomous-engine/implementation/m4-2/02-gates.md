# Gates

| Gate | Exige |
|---|---|
| G1 requisitos | evidencia individual por criterio obligatorio |
| G2 build | sintaxis Python, sin ejecutar |
| G3 tests | suites obligatorias `PASSED` y al menos un test aprobado |
| G4 integridad | suite protegida; ninguna suite pierde tests; ningún archivo de test fuera del plan o borrado |
| G5 revisión | invocación independiente y sin escritura aprobó esta revisión |
| G6 QA | casos por criterio y suite protegida verde; lo que declara QA solo puede restar |
| G7 hallazgos | ningún bloqueante abierto |
| G8 alcance | cambios dentro del plan, sin secretos ni dependencias nuevas |
| G9 presupuesto | límites duros; los tokens solo advierten |
| G10 smoke | suite de recorrido básico `PASSED` |

`COMPLETED` se escribe únicamente desde `complete()`, con el workspace igual a la revisión validada. Excepciones: solo una persona, con motivo (criterios `human`, hallazgos aceptados).

`VERIFIED` ahora exige la misma suite roja antes y verde después, o una revisión independiente aprobada de la revisión nueva.
