# MateIDE

[English](README.md) · **Castellano**

**Un proyecto de [MateLabs](https://matelabs.site).**

IDE de escritorio (Electron + React + TypeScript) para los proyectos de MateLabs: terminal integrada, archivos con pestañas, git y ramas, GitHub, notas y agentes de Claude Code.

## Ejecutar

```bash
npm install
npm run dev            # en Linux sin sandbox de Chromium: npm run dev:nosandbox
npm run typecheck
npm run build
```

`node-pty` es un módulo nativo: `npm install` lo recompila para Electron (`postinstall`) y necesita `python3`, `make` y `g++`. Para rehacerlo: `npm run rebuild:native`. `npm run install:desktop` crea el lanzador de escritorio en Linux.

## Qué trae

- **Archivos:** árbol del repo (respeta `.gitignore`, no muestra credenciales), pestañas de vista previa/fijas, `Ctrl+P` para buscar.
- **Terminal:** shells reales (node-pty + xterm.js) en un panel inferior o lateral, varias pestañas y división. `` Ctrl+` `` muestra/oculta. Sugerencias de comandos y lanzador `@`.
- **Git y ramas:** estado del repo, selector de ramas (checkout o vista de solo lectura sin tocar la carpeta), fast-forward desde el remoto, worktrees.
- **GitHub:** tus PRs y los que esperan tu revisión (vía `gh`), detalle y diff, aprobar y mergear.
- **Notas:** fragmentos guardados desde cualquier pantalla o la terminal (SQLite local).
- **Agentes:** muestra los 4 agentes de MateIDE (estado instalado/no en el repo) y los propios del repo, y los invoca con `claude --agent <nombre>` en una terminal. El botón **Instalar agentes MateIDE** copia las plantillas de `resources/agents/` a `.claude/agents/` del repo abierto: solo cuando lo pedís, sin pisar archivos existentes (sobrescribir pide confirmación) y no disponible al mirar una rama sin checkout.
  - `mate-help`: orquestador. Descompone el pedido y delega con la herramienta Agent; no escribe código.
  - `mate-backend` / `mate-frontend`: implementan en su área; detectan el stack leyendo el repo.
  - `mate-test`: escribe y ejecuta tests; no modifica código de producción.

Dentro de Claude Code, el `@` simple es de Claude (archivos); con **`@@`** MateIDE ofrece los agentes del repo y al elegir uno escribe `@agent-<nombre> ` en el cuadro de Claude (no ejecuta nada). Los agentes tienen que estar en `.claude/agents/` y Claude tiene que haberse iniciado después de crearlos.

El lanzador `@` al inicio de una línea de la terminal busca agentes y scripts de `npm`; al pulsar Enter arma el comando real, por ejemplo `claude --agent mate-help 'texto'`.
- **Mission Control:** resumen de lo que corre, lo que espera respuesta, errores y actividad reciente.
- **Decision Center:** las preguntas pendientes de los agentes y decisiones manuales, con prioridad, posponer y borradores. Enviar una respuesta a la terminal es opt-in.
- **Notificaciones:** campana en la barra de estado, avisos del sistema con la ventana en segundo plano, modo foco / no molestar y preferencias por repo.
- **Workspaces:** fichas sobre los worktrees de git: adoptar, crear, reparar, diagnosticar antes de limpiar y archivar (no borra código).
- **Gasto de tokens** e **Historial de prompts:** leídos de los transcripts locales de Claude Code.
- **Barra de estado:** muestra con qué cuenta de Claude Code estás (`claude auth status`).
- **Flujos:** sesiones de Claude Code del repo (en curso o con delegaciones a agentes) con su **grafo** (turno → agentes y herramientas, coloreado por tipo de agente, con tokens/duración y marcas de las delegaciones más caras) y su **timeline**. Cada delegación se clasifica por motivo inferido (exploración, verificador, en paralelo, individual), filtrable. Botón para retomar la sesión en una terminal.
- **Live Tasks:** árbol sesión → agentes → subagentes del repo y sus worktrees, con estado, actividad, orden por columna y filtros. Marca las sesiones que esperan una decisión (confirmada o «posible», si se infiere del texto). Se puede detener, retomar, ver el flujo o **Seguir en sesión nueva** (abre Claude con un resumen pegado, sin enviarlo).
- **Asistente:** chat sobre el repo. Cada respuesta es una corrida de `claude -p` en la carpeta del repo, en solo lectura (Read/Grep/Glob; sin Bash ni edición, y sin leer archivos que parezcan secretos), que lee el código y los docs y cita los archivos. Las conversaciones se guardan por repo en la carpeta de datos de la app y continúan la misma sesión de Claude.
- **Memoria:** la memoria que Claude Code guarda para el proyecto (`~/.claude/projects/<repo>/memory`), con índice, búsqueda y filtro por tipo. Solo lectura.
- **Catálogo:** skills, comandos y hooks que define el repo (`.claude/`) con su uso real en las sesiones (cuántas veces, cuándo, con qué argumentos); marca los hooks sin cablear en `settings.json` y los que nunca se usaron.
- **Salud:** revisión de solo lectura de las herramientas (git, gh, claude) y de la configuración de Claude Code del repo (CLAUDE.md, agentes, comandos, skills, hooks, memoria); cada hallazgo abre el archivo.

## Notas

Una nota se puede **marcar como privada** (menú de la nota): su texto no se muestra ni se busca hasta que lo pedís, y se oculta al perder el foco la ventana. La selección en pantalla también ofrece **Citar en la terminal**.

Las notas pertenecen al repo abierto (se guardan en SQLite con la rama, el PR y la fecha del momento de captura). Se crean con **Nueva nota**, o seleccionando texto y eligiendo **Agregar a notas** (clic derecho, en la terminal o en cualquier pantalla); un aviso confirma con **Ver nota**. En la terminal, el menú contextual suma **Copiar y agregar a notas** y la opción **Guardar en notas al copiar** (apagada por defecto): con ella, cada copia (`Ctrl+Shift+C` o menú) queda también como nota. Búsqueda, filtro por origen (Terminal / Pantalla / Manual), orden Manual / Más recientes / Más antiguas y vista tarjetas o lista. El orden manual se cambia arrastrando desde el asa o con *Mover arriba / abajo*, solo sin búsqueda ni filtros. Tests: `npm run test:notes`. Para probar con datos aparte: `MATEIDE_USER_DATA=/ruta/vacia npm run start`.

## Terminal y ventana

Las pestañas se reordenan arrastrando y las de Claude recuperan su conversación al reabrir la app. Se pueden soltar archivos sobre la terminal (pega la ruta), citar texto seleccionado y ver cuánto contexto lleva usada cada sesión. `Ctrl` `+` / `-` / `0` cambia el zoom (se recuerda). Tema **Matrix** rediseñado.

Tests de estos módulos: `npm run test:observe`, `attention`, `mission`, `decisions`, `notifications`, `prompts`, `workspaces`, `zoom`.

## Estructura

- `src/main/`: proceso principal (ventana, IPC, terminal, git, GitHub, notas).
- `src/preload/index.ts`: expone `window.mate`.
- `src/renderer/`: interfaz React.
- `src/shared.ts`: tipos compartidos.

## Restricciones

- No llama a ninguna API de modelos por su cuenta: la IA es siempre la CLI `claude` del usuario, ya sea en la terminal integrada o, en solo lectura, desde el Asistente.
- Solo lee el repo, con excepciones explícitas: cambiar de rama (checkout o worktree) y traer cambios con `--ff-only`.
- No escribe en `.claude/` de los repos por su cuenta: solo cuando pulsás **Instalar agentes MateIDE**.

## Estado

Versión 0.1.0, en desarrollo temprano. La interfaz está en castellano (por defecto) e inglés.

## Dependencias y scripts de instalación

- `npm install` avisa que `esbuild` (`postinstall`) y `node-pty` (`node-gyp rebuild`) tienen scripts de instalación sin aprobar. Se revisan con `npm install-scripts ls` y se aprueban con `npm install-scripts approve esbuild node-pty`. Mientras tanto, `npm run rebuild:native` recompila `node-pty` para Electron y alcanza para desarrollar.
- `package.json` fuerza `tar@^8` en `overrides`: la versión 7.x que trae `@electron/rebuild` → `node-gyp` tiene vulnerabilidades altas (`npm audit`). Solo se usa en build, no en runtime. Si `npm run rebuild:native` falla al bajar los headers de Electron, quitar el override.

## Diagramas

Mapas del repositorio abierto, generados a partir de **sus archivos** (no de MateIDE): vista **Código** (módulos o símbolos, imports, inyección, llamadas resolubles, rutas) y vista **Arquitectura** (package.json, Dockerfile, Compose, clientes importados, menciones en README/docs).

- Cada nodo y cada flecha llevan evidencia (archivo, líneas, regla del extractor). Tres niveles: *comprobado* (regla estática), *declarado* (manifiesto/config/docs) e *inferido* (trazo discontinuo, con motivo). Un import no es una llamada; una dependencia sin uso no dibuja conexión; `depends_on` de Compose es orden de arranque.
- El análisis corre en un worker del proceso principal, con progreso, cancelación y resultado parcial explícito (límites de archivos/bytes/nodos). No ejecuta código del repo ni escribe en él; no lee `.env`, claves ni enlaces simbólicos que salgan de la raíz.
- Se guarda por repositorio en la carpeta de datos de MateIDE (escritura atómica), avisa cuando está desactualizado (cambios sin commit, archivos nuevos, rama) y advierte si un archivo cambió antes de saltar a una línea.
- Exporta JSON y Mermaid determinista (etiquetas escapadas, sin enlaces ni callbacks). «Explicar con IA» usa tu CLI `claude` (solo lectura) y solo se aceptan resúmenes que citen IDs de evidencia reales; nunca asciende algo a «comprobado».
- Límites: análisis semántico solo para JavaScript/TypeScript; Python, Go, PHP, Java, Kubernetes y Terraform no tienen adaptador (se informan como no soportados). No se resuelven interfaces/tokens de DI. El layout se calcula en el renderer (para grafos muy grandes, acotá el alcance).

Tests: `npm run test:diagrams`.

## Base de datos

Estructura de datos del repositorio abierto, **reconstruida estáticamente** desde sus archivos: tres vistas (Diagrama entidad-relación, Estructura y Consultar). El encabezado dice siempre «Esquema reconstruido desde el repositorio»: no es la estructura comprobada de una base real y no se sabe qué migraciones están aplicadas (la UI usa «Interpretada / Parcial / No soportada», nunca «Aplicada»).

- **Formatos interpretados (SQL):** Flyway (`V…__*.sql`, repetibles `R__`, undo ignorados), golang-migrate (`.up.sql`), goose/dbmate/sql-migrate (solo la sección Up), Prisma Migrate (`migration.sql`), SQL numerado y archivos de esquema (`schema.sql`, `structure.sql`, `init.sql`…). `schema.prisma` se lee como fuente ORM **separada** (no completa el historial; se listan las discrepancias).
- **Operaciones soportadas:** CREATE/DROP/RENAME de tablas; ADD/DROP/RENAME/ALTER de columnas (tipo, NULL, default); PK, UNIQUE, CHECK y FK (simples y compuestas, ON DELETE/UPDATE); CREATE/DROP/RENAME de índices (únicos, parciales, método, INCLUDE); comentarios de columnas. Solo la dirección de avance.
- **Incertidumbre explícita:** historial sin baseline, `DO $$`/EXECUTE con DDL, `ALTER TABLE` no soportado, versiones duplicadas o fuentes con orden ambiguo dejan el origen en «Parcial», marcan las tablas afectadas y las consultas responden «no se encontró en las fuentes interpretadas» en lugar de «no existe».
- **Otros formatos** (Knex, TypeORM, Sequelize, Django, Alembic, Laravel, Rails, Liquibase) se **detectan por estructura de carpetas pero no se interpretan**. Vistas, funciones, triggers, secuencias y tipos se listan como objetos no modelados.
- Dialecto: se toma de la configuración del proyecto (pom.xml, application.yml, docker-compose, package.json, Prisma) y, solo si falta, de la sintaxis; si hay evidencia contradictoria queda «desconocido». No se asume PostgreSQL.
- No se conecta a ninguna base, no ejecuta migraciones ni archivos del repo y no escribe en él. Los análisis se guardan por repositorio en la carpeta de datos de MateIDE, avisan cuando están desactualizados y se pueden exportar a JSON y Mermaid ER (si una cardinalidad no se puede determinar, la relación queda como comentario en el Mermaid y completa en el JSON).
- La pregunta libre usa tu CLI `claude` solo para traducirla a una consulta guiada (recibe nombres de tablas y columnas, nunca datos); los nombres que invente se descartan.

Tests: `npm run test:database`.

## Licencia

[MIT](LICENSE)
