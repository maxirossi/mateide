# Spike: HTTP local en el sandbox

## Conclusión: **UNSUPPORTED** en este equipo
Ningún mecanismo sin privilegios crea un espacio de red aislado. El sandbox queda como estaba: no se relajó nada.

Reproducir: `node scripts/spike-sandbox-net.mjs`. La sonda corre dentro de cada entorno y comprueba el efecto: interfaces visibles, loopback propio, acceso a un servicio del host y existencia de ruta externa (sin enviar paquetes).

| Mecanismo | Resultado |
|---|---|
| control sin aislar | ve `enp3s0`, alcanza el servicio del host y tiene ruta externa (la sonda discrimina) |
| `unshare --user --net` | no arranca: `uid_map: Operación no permitida` |
| `bwrap --unshare-net` | no arranca: `loopback: Failed RTM_NEWADDR` |
| `systemd-run --user -p PrivateNetwork=yes` | **arranca y no aísla**: ignora la opción sin error |

Causa: `kernel.apparmor_restrict_unprivileged_userns = 1`. Cambiarlo, o instalar un perfil AppArmor, requiere administrador y modifica el sistema: fuera de alcance. No se intentó tomar prestado el perfil de otra aplicación, porque sería eludir esa restricción.

## Efecto medido sobre MateNotes (copia, sandbox actual)
| Módulo | Tests | Errores |
|---|---|---|
| `test_repository` | 22 | 0 |
| `test_service` | 11 | 0 |
| `test_server` | 19 | **18**, `PermissionError` |

Node no se probó: el sandbox actual solo lanza Python.

## Alternativas (decisión pendiente)
| Opción | Aísla | Costo |
|---|---|---|
| A. Exigir tests HTTP en proceso (como `webhost.ts`) | sí | restringe cómo se escriben los tests |
| B. Perfil AppArmor para un lanzador propio, instalado por vos con sudo | sí | cambio del sistema, opcional y reversible |
| C. Correr esos tests fuera del sandbox con permiso explícito | **no** | riesgo con código generado |
| D. Landlock TCP + seccomp | no: filtra por puerto | — |

Recomiendo A para el MVP, y B solo si la necesitás. MateNotes, tal como está, no pasaría el gate de tests con A.
