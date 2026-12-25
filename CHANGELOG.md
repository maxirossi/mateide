# Changelog

This project follows [Semantic Versioning](https://semver.org/).

## [0.1.0-alpha.3]

- Database: the schema is now rebuilt from Alembic migrations too, without running any Python.

## [0.1.0-alpha.2]

- MateIDE updates itself: it tells you when there is a new version and installs it if you accept (AppImage, .deb, Windows). On macOS it opens the download page.
- Drag a folder onto the window to open it.
- Open a folder from the terminal with `matecode <folder>` (.deb, or `npm run install:cli` from source). A second launch now reuses the running MateIDE: it focuses the window with that folder or opens a new one.

## [0.1.0-alpha.1]

First downloadable alpha. Expect bugs and changes.

### English

**Features**

- File tree and tabbed viewer that respect `.gitignore`; file search with Ctrl/Cmd+P.
- Integrated terminal with several tabs and splits.
- Git status, branch view without checkout, fast-forward, worktrees and workspaces.
- GitHub pull requests: list, detail, diff, approve and merge (needs `gh`).
- Claude Code: project agents, Mission Control, Decision Center, Live Tasks, session flows, token usage, prompt history, assistant, memory and catalog of skills and hooks.
- Notes stored in local SQLite.
- Code diagrams and database schema reconstructed from the repository's files.
- Spanish and English interface.

**Supported platforms** — Linux x64 (AppImage, .deb): checked with an automated smoke test of the packaged app. Windows x64 and macOS (Intel, Apple Silicon): experimental, not yet used by hand on real machines.

**Installation** — See [docs/INSTALLATION.md](https://github.com/maxirossi/mateide/blob/main/docs/INSTALLATION.md).

**Requirements and external dependencies** — No Node.js, Python or compiler needed. `git` is required to work with repositories. Claude Code is needed for agents and the assistant, GitHub CLI (`gh`) for pull requests, Node.js/npm only to run your repository's npm scripts.

**Known limitations**

- No automatic updates: download each new version by hand.
- On Windows, stopping a Claude session from Live Tasks does not work; stop it from its terminal.
- Where Linux restricts user namespaces (Ubuntu 23.10+), the AppImage asks before starting without the sandbox. Prefer the .deb.
- Code diagrams analyse JavaScript and TypeScript only.

**Security and signing** — The installers are not signed with a commercial certificate. Windows SmartScreen and macOS Gatekeeper will warn. macOS builds have an ad-hoc signature and are not notarized. Verify downloads with `SHA256SUMS.txt`.

**Feedback** — [Open an issue](https://github.com/maxirossi/mateide/issues). Remove secrets and private data first.

### Castellano

Primera alpha descargable. Puede tener errores y cambios.

**Funcionalidades**

- Árbol de archivos y visor con pestañas que respetan `.gitignore`; búsqueda con Ctrl/Cmd+P.
- Terminal integrada con pestañas y división.
- Estado de git, ver ramas sin checkout, fast-forward, worktrees y espacios de trabajo.
- Pull requests de GitHub: lista, detalle, diff, aprobar y mergear (requiere `gh`).
- Claude Code: agentes del proyecto, Mission Control, Decision Center, Live Tasks, flujos de sesión, consumo de tokens, historial de prompts, asistente, memoria y catálogo de skills y hooks.
- Notas guardadas en SQLite local.
- Diagramas de código y esquema de base de datos reconstruidos desde los archivos del repositorio.
- Interfaz en castellano e inglés.

**Plataformas** — Linux x64 (AppImage, .deb): comprobado con una prueba automática de la app empaquetada. Windows x64 y macOS (Intel, Apple Silicon): experimentales, todavía sin uso manual en equipos reales.

**Instalación** — Ver [docs/INSTALLATION.es.md](https://github.com/maxirossi/mateide/blob/main/docs/INSTALLATION.es.md).

**Requisitos y dependencias externas** — No hace falta Node.js, Python ni compilador. `git` es necesario para trabajar con repositorios; Claude Code para los agentes y el asistente; GitHub CLI (`gh`) para los pull requests; Node.js/npm solo para correr los scripts de npm de tu repositorio.

**Limitaciones conocidas**

- Sin actualizaciones automáticas: cada versión se descarga a mano.
- En Windows no funciona detener una sesión de Claude desde Live Tasks; detenela desde su terminal.
- Donde Linux restringe los user namespaces (Ubuntu 23.10+), la AppImage pregunta antes de abrir sin sandbox. Conviene el .deb.
- Los diagramas de código analizan solo JavaScript y TypeScript.

**Seguridad y firma** — Los instaladores no están firmados con un certificado comercial. SmartScreen (Windows) y Gatekeeper (macOS) van a advertir. En macOS la firma es ad hoc y sin notarizar. Verificá las descargas con `SHA256SUMS.txt`.

**Comentarios y errores** — [Abrí un issue](https://github.com/maxirossi/mateide/issues). Quitá antes los secretos y datos privados.
