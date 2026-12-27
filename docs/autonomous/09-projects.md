# Proyectos nuevos

**Nuevo proyecto** (menú lateral, `Archivo`, Autonomous Mode, pantalla vacía, `Ctrl+Alt+N`) abre un asistente de cinco pasos. El proceso principal (`src/project/initializer.ts`) valida y escribe.

## Plantillas

Empty Project, Python Standard Library, Python CLI, Python Game Starter y Static HTML/CSS/JS (`src/project/templates.ts`). Solo se sustituyen `{{name}}` y `{{description}}` (este último solo en Markdown). No se instala nada ni se ejecuta código.

## Garantías

- No sobrescribe: el destino no puede existir.
- Rechaza nombres inválidos, rutas con `..`, carpetas contenedoras con symlinks, carpetas ocultas o de sistema, carpetas propias de MateIDE y repos anidados (con Git activado).
- Si algo falla, borra solo lo que creó.
- `git init` sin shell y sin plantillas de hooks; sin remotos ni commits.

## Registro de confianza

MateIDE guarda en `<userData>/projects.json` el ID, la ruta, la plantilla, los agentes activos y el hash de cada archivo generado. `.mateide/project.json` por sí solo no autoriza nada.

## Modos de workspace

| Modo | Condición |
|---|---|
| `NEW_EMPTY_WORKSPACE` | Carpeta vacía |
| `MATEIDE_INITIALIZED_WORKSPACE` | Registrada por MateIDE, ID coincidente y sin archivos que no haya creado MateIDE |
| `EXISTING_WORKSPACE` | No habilitado: se rechaza |

Los agentes no pueden escribir en `.git`, `.mateide`, otros ocultos, `AGENTS.md` ni `CLAUDE.md`. Autonomous Mode solo construye Python: los proyectos estáticos se rechazan.

## Agentes

16 definiciones en `src/project/catalog.ts` (5 centrales y 11 especialistas) con 5 presets. El motor usa solo ese texto, nunca el de los archivos del proyecto. De los especialistas, el motor agrega hoy las indicaciones de `mate-python`, `mate-gamedev`, `mate-backend` y `mate-database` al desarrollador; los demás son definiciones para consultar o exportar a Claude Code.
