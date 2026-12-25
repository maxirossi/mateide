# MateIDE

[English](./README.md) · **Castellano**

MateIDE es un IDE de escritorio para trabajar con Claude Code. Seguí varias sesiones, identificá qué agente necesita una respuesta y revisá los cambios junto a tu terminal y tus worktrees de Git.

[Descargar](#descargar) · **Desde el código:** [Linux](#linux) · [macOS](#macos) · [Windows](#windows) · [Primer inicio](#primer-inicio) · [Problemas frecuentes](#problemas-frecuentes) · [Cómo contribuir](#cómo-contribuir)

En desarrollo inicial · Interfaz en castellano (predeterminado) e inglés · [MIT](./LICENSE) · [MateLabs](https://matelabs.site/)

## Descargar

MateIDE está en **alpha** (0.1.0-alpha.3). Los instaladores no necesitan Node.js, npm, Python ni compilador.

| Sistema | Descarga |
| --- | --- |
| Linux x64 | [`.deb`](https://github.com/maxirossi/mateide/releases/download/v0.1.0-alpha.3/MateIDE-0.1.0-alpha.3-linux-x64.deb) (recomendado) · [AppImage](https://github.com/maxirossi/mateide/releases/download/v0.1.0-alpha.3/MateIDE-0.1.0-alpha.3-linux-x64.AppImage) |
| Windows x64 (experimental) | [instalador `.exe`](https://github.com/maxirossi/mateide/releases/download/v0.1.0-alpha.3/MateIDE-0.1.0-alpha.3-windows-x64-setup.exe) |
| macOS Intel (experimental) | [`.dmg`](https://github.com/maxirossi/mateide/releases/download/v0.1.0-alpha.3/MateIDE-0.1.0-alpha.3-macos-x64.dmg) |
| macOS Apple Silicon (experimental) | [`.dmg`](https://github.com/maxirossi/mateide/releases/download/v0.1.0-alpha.3/MateIDE-0.1.0-alpha.3-macos-arm64.dmg) |

[SHA256SUMS.txt](https://github.com/maxirossi/mateide/releases/download/v0.1.0-alpha.3/SHA256SUMS.txt) · Los instaladores no están firmados con un certificado comercial: Windows y macOS van a advertir al abrirlos.

- **Instalarlo:** [guía de instalación](./docs/INSTALLATION.es.md) · [problemas frecuentes](./docs/TROUBLESHOOTING.es.md) · [cambios](./CHANGELOG.md)
- **Ejecutar o modificar el código:** [desde el código fuente](#antes-de-empezar), más abajo.
- **Opcional:** [Claude Code](https://code.claude.com/docs/es/setup) para los agentes y el asistente.
- **Opcional:** [GitHub CLI](https://cli.github.com/) para los pull requests.

## Antes de empezar

Estos pasos abren la aplicación de Electron en modo de desarrollo. Seguí solo la sección de tu sistema operativo. Podés probar el explorador de archivos y la terminal antes de configurar Claude Code o GitHub.

Instalá [Node.js LTS con npm](https://nodejs.org/es/download) y volvé a abrir la terminal. La terminal integrada usa `node-pty`, un módulo nativo que `npm install` recompila para Electron. Por eso necesitás Python y herramientas de compilación de C++.

~~~text
node --version
npm --version
~~~

> Los pasos para macOS y Windows siguen los [requisitos de compilación nativa](https://github.com/nodejs/node-gyp#installation). Falta confirmar el funcionamiento completo de MateIDE en esos sistemas.

## Linux

En **Ubuntu o Debian**, abrí una terminal desde tu escritorio e instalá Git y las herramientas de compilación.

~~~bash
sudo apt update
sudo apt install git python3 build-essential
~~~

En **Fedora**, usá este comando en su lugar.

~~~bash
sudo dnf install git python3 make gcc-c++
~~~

En ambas distribuciones, ejecutá estos comandos con tu usuario habitual.

~~~bash
git clone https://github.com/maxirossi/mateide.git
cd mateide
npm install
npm run dev
~~~

Para crear un acceso directo opcional, cerrá la aplicación y ejecutá este comando desde la raíz del repositorio.

~~~bash
npm run install:desktop
~~~

## macOS

Abrí Terminal e instalá las herramientas de línea de comandos de Xcode para disponer de Git, Clang y Make. Si ya las tenés, omití este paso.

~~~bash
xcode-select --install
~~~

Esperá a que termine la instalación. Probá `python3 --version`. Si falla, instalá [Python 3 para macOS](https://www.python.org/downloads/macos/). Después iniciá MateIDE.

~~~bash
git clone https://github.com/maxirossi/mateide.git
cd mateide
npm install
npm run dev
~~~

## Windows

1. Instalá [Git para Windows](https://git-scm.com/download/win) y [Python 3](https://www.python.org/downloads/windows/). Agregá Python al PATH.
2. Instalá [Visual Studio Build Tools](https://visualstudio.microsoft.com/downloads/#build-tools-for-visual-studio-2022). Elegí **Desarrollo para el escritorio con C++** e incluí MSVC y el SDK de Windows.
3. Abrí una ventana nueva de **PowerShell**. Comprobá `git --version` y `python --version`, y ejecutá estos comandos.

~~~powershell
git clone https://github.com/maxirossi/mateide.git
cd mateide
npm install
npm run dev
~~~

## Primer inicio

1. Esperá a que aparezca la ventana de MateIDE. Dejá abierta la terminal desde la que lo iniciaste.
2. Abrí un repositorio Git local de confianza. Buscá un archivo con **Ctrl+P** o recorré el árbol de archivos.
3. Abrí la terminal integrada y ejecutá `git status`. Verificá que aparezca la rama correcta.
4. Para volver a abrir la aplicación, iniciá una terminal en la carpeta `mateide` que clonaste y ejecutá `npm run dev`.

### Integraciones opcionales

**Claude Code** — Seguí la [guía de instalación para tu sistema](https://code.claude.com/docs/es/setup). Ejecutá `claude --version` y después `claude` en un proyecto de confianza. Iniciá sesión si te lo pide. MateIDE usa tu CLI local para las consultas de IA, sin llamar directamente a la API del modelo.

**GitHub** — Instalá [GitHub CLI](https://cli.github.com/) para consultar y revisar pull requests. Si ya iniciaste sesión, omití el primer comando.

~~~text
gh auth login
gh auth status
~~~

Reiniciá MateIDE después de instalar cualquiera de las dos herramientas para que reconozca el PATH actualizado.

## Trabajar en MateIDE

- **Terminal y archivos** — Dividí la terminal en paneles, fijá vistas previas y escribí `@` para buscar agentes o scripts de npm.
- **Agentes** — Usá `mate-help`, `mate-backend`, `mate-frontend`, `mate-test` o los agentes del repositorio. Dentro de Claude Code, escribí `@@` para ver los del proyecto.
- **Mission Control y Decision Center** — Consultá sesiones activas, errores y preguntas pendientes. Podés posponer una respuesta o guardar un borrador antes de decidir si lo enviás a la terminal.
- **Flows y Live Tasks** — Explorá el grafo de agentes y la cronología de cada sesión. Consultá los prompts y el consumo de tokens a partir de las transcripciones locales de Claude Code.
- **Git y GitHub** — Inspeccioná otra rama sin cambiar la actual, organizá worktrees en espacios de trabajo, compará cambios y revisá pull requests.
- **Notas y contexto** — Guardá fragmentos en SQLite local, revisá la memoria del proyecto, explorá skills y hooks, y comprobá la configuración.
- **Diagramas y base de datos** — Explorá relaciones entre archivos y reconstruí esquemas desde migraciones SQL o `schema.prisma` sin conectarte a la base. El análisis semántico cubre JavaScript y TypeScript.

> Cambiar de rama, traer cambios, crear worktrees e instalar agentes en `.claude/agents/` puede modificar el repositorio. Los comandos y agentes de la terminal se ejecutan con los permisos de tu usuario.

## Problemas frecuentes

| Síntoma | Qué hacer |
| --- | --- |
| `node-gyp` no encuentra Python o el compilador | Revisá los requisitos de tu sistema, abrí otra terminal y repetí `npm install`. |
| Aparece `NODE_MODULE_VERSION` después de actualizar | Cerrá MateIDE, ejecutá `npm run rebuild:native` en la raíz de MateIDE y reiniciá con `npm run dev`. |
| Windows muestra `MSB8040` | En Visual Studio Installer, elegí **Modificar → Componentes individuales** e instalá las [bibliotecas Spectre](https://github.com/microsoft/node-pty#windows) correspondientes a tu compilador y arquitectura. |
| PowerShell bloquea `npm.ps1` | Usá `npm.cmd install` y `npm.cmd run dev`. |
| Linux informa un error del sandbox de Chromium | Revisá la política de espacios de nombres de usuario de tu distribución. Evitá desactivar el sandbox para el uso habitual. |
| No se encuentra `claude` o `gh` | Probá el comando en la misma terminal desde la que iniciás MateIDE. Volvé a abrirla después de cambiar el PATH. |

## Cómo contribuir

Tu aporte es bienvenido: el código, los reportes de errores, las ideas y la documentación suman.

1. **Elegí algo.** [Abrí un issue](https://github.com/maxirossi/mateide/issues) para reportar un error o conversar una idea antes de construirla.
2. **Hacé un fork y ejecutalo.** [Forkeá el repositorio](https://github.com/maxirossi/mateide/fork), cloná tu fork y seguí los pasos de tu sistema operativo.
3. **Hacé tu cambio** en una rama. Que resuelva una sola cosa.
4. **Comprobalo.** Ejecutá `npm run typecheck`, `npm run build` y las pruebas de los módulos que tocaste (ver [Desarrollo](#desarrollo)).
5. **Abrí un pull request** que explique qué cambia, por qué y cómo lo probaste.

La interfaz está en castellano e inglés. El texto en castellano es la clave de traducción, así que cada texto nuevo necesita su entrada en inglés en `src/i18n/en/`.

## Desarrollo

Ejecutá estas comprobaciones desde el repositorio de MateIDE. `npm test` corre todos los módulos.

~~~bash
npm run typecheck
npm run build
npm test
~~~

Usá `npm run` para listar todos los scripts. Las pruebas por módulo siguen el formato `npm run test:<nombre>` (`notes`, `observe`, `attention`, `mission`, `decisions`, `notifications`, `prompts`, `workspaces`, `zoom`, `diagrams`, `database`, `env`, `release`). Packaging and releases: [docs/RELEASE.md](./docs/RELEASE.md).

- `src/main/` — Proceso principal de Electron, IPC e integraciones del sistema.
- `src/preload/index.ts` — Puente a `window.mate`.
- `src/renderer/` — Interfaz React.
- `src/shared.ts` — Tipos compartidos de TypeScript.

[Reportá un problema](https://github.com/maxirossi/mateide/issues) indicando tu sistema operativo, versión de Node.js, comando que falló y mensaje de error. Quitá las credenciales y los datos privados del proyecto antes de publicar.

## Licencia

[MIT](./LICENSE) · [MateLabs](https://matelabs.site/)
