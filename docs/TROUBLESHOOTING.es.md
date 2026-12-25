# Problemas frecuentes

[English](./TROUBLESHOOTING.md) · **Castellano**

Problemas de la app instalada. Para problemas al ejecutar desde el código, ver el [README](../README.es.md#problemas-frecuentes).

## Linux: la AppImage dice que no hay sandbox

Ubuntu 23.10 y posteriores restringen los user namespaces sin privilegios, que el sandbox de Chromium necesita dentro de una AppImage. **Instalá el `.deb`**: trae un perfil de AppArmor y funciona con sandbox. "Continuar sin sandbox" funciona, pero con menos aislamiento.

## Linux: la AppImage no arranca

Instalá FUSE 2 (`sudo apt install libfuse2t64`) o ejecutala con `--appimage-extract-and-run`.

## No encuentra `claude`, `gh`, `git` o `node`

MateIDE lee el `PATH` de tu shell de inicio (macOS y Linux) y además busca en las carpetas de instalación habituales. Comprobá que el comando funcione en una terminal nueva y entrá en **Salud → Volver a revisar**. En Windows, reiniciá MateIDE después de instalar una herramienta.

## La terminal no abre

Anotá el mensaje del panel de terminal. En macOS verificá que instalaste la versión de tu procesador. En Windows la terminal usa PowerShell. Reportalo con la versión del sistema.

## Windows: detener una sesión no funciona

Limitación conocida: detenela con Ctrl+C en su terminal.

## Registro

Abrí MateIDE desde una terminal para ver sus mensajes (`mateide` con el `.deb`). Quitá secretos y datos privados antes de adjuntar algo a un [issue](https://github.com/maxirossi/mateide/issues).
