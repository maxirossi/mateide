# Instalar MateIDE

[English](./INSTALLATION.md) · **Castellano**

Los instaladores no necesitan Node.js, npm, Python ni compilador. MateIDE está en **alpha**.

Descargá los archivos desde la [sección Descargar del README](../README.es.md#descargar). Para compilarlo vos, [ejecutalo desde el código](../README.es.md#antes-de-empezar).

Las versiones para Windows y macOS son experimentales. Los ejemplos usan la 0.1.0-alpha.1.

## Verificar la descarga

Bajá `SHA256SUMS.txt` a la misma carpeta.

```bash
sha256sum --ignore-missing -c SHA256SUMS.txt      # Linux
shasum -a 256 --ignore-missing -c SHA256SUMS.txt  # macOS
```

```powershell
Get-FileHash .\MateIDE-0.1.0-alpha.1-windows-x64-setup.exe -Algorithm SHA256
# compará con la línea de ese archivo en SHA256SUMS.txt
```

## Linux (x64)

**Debian / Ubuntu (recomendado)** — funciona con el sandbox de Chromium y agrega MateIDE al menú de aplicaciones.

```bash
sudo apt install ./MateIDE-0.1.0-alpha.1-linux-x64.deb
```

Se quita con `sudo apt remove mateide`.

**AppImage** — sin instalación.

```bash
chmod +x MateIDE-0.1.0-alpha.1-linux-x64.AppImage
./MateIDE-0.1.0-alpha.1-linux-x64.AppImage
```

Puede necesitar FUSE 2 (`sudo apt install libfuse2t64`, o `libfuse2` en versiones anteriores). En sistemas que restringen los user namespaces pregunta antes de abrir sin sandbox; ver [Problemas frecuentes](./TROUBLESHOOTING.es.md).

## Abrir una carpeta

Arrastrala a la ventana de MateIDE, o desde la terminal:

```bash
matecode ~/proyectos/mi-repo   # o `matecode .`
```

El `.deb` trae `matecode`. Si lo corrés desde el código, instalalo con `npm run build && npm run install:cli`. Con la AppImage, Windows o macOS, pasale la carpeta al ejecutable de MateIDE.

## Windows (x64)

Ejecutá `MateIDE-…-windows-x64-setup.exe`. Instala para tu usuario y permite elegir la carpeta. El instalador no está firmado: SmartScreen muestra "Windows protegió su PC". Si lo bajaste de este repositorio y el checksum coincide, elegí **Más información → Ejecutar de todas formas**. No desactives SmartScreen.

## macOS

`macos-arm64` para Apple Silicon (M1 en adelante) y `macos-x64` para Intel. Abrí el `.dmg` y arrastrá MateIDE a **Aplicaciones**. La app no está notarizada, así que el primer inicio se bloquea. Entrá en **Ajustes del Sistema → Privacidad y seguridad** y elegí **Abrir igualmente** para MateIDE. No desactives Gatekeeper.

## Herramientas externas

MateIDE abre sin ellas; la sección **Salud** dice cuáles faltan y cómo instalarlas.

| Herramienta | Para qué |
| --- | --- |
| [Git](https://git-scm.com/downloads) | Repositorios, ramas, worktrees |
| [Claude Code](https://code.claude.com/docs/es/setup) | Agentes, asistente, explicaciones con IA |
| [GitHub CLI](https://cli.github.com/) (`gh auth login`) | Pull requests |
| [Node.js + npm](https://nodejs.org/es) | Solo los scripts de npm de tu repositorio |

MateIDE no las instala y no distribuye credenciales.

## Actualizaciones

MateIDE avisa cuando hay una versión nueva y la instala si aceptás (AppImage, `.deb` y Windows; el `.deb` pide la contraseña). En macOS abre la página de descarga. Se puede buscar a mano o desactivar el aviso desde **Ayuda**. La 0.1.0-alpha.1 no se actualiza sola: bajá la siguiente a mano.

## Tus datos

Las notas y preferencias viven fuera de la instalación y se conservan al actualizar o desinstalar: `~/.config/MateIDE` (Linux), `%APPDATA%\MateIDE` (Windows), `~/Library/Application Support/MateIDE` (macOS).
