import type { MenuItemConstructorOptions } from "electron";
import { getLang, t } from "../i18n/index.ts";

// The window's top menu bar. Items that belong to the renderer (terminal, open repo) do not act here: they send an action
// name that the page handles, so the same code runs whether it comes from the menu, a button or a shortcut.

export type MenuAction =
  | "repo:open"
  | "project:new"
  | "window:new"
  | "terminal:new"
  | "terminal:split"
  | "terminal:dock"
  | "terminal:toggle"
  | "terminal:claude-new"
  | "terminal:claude-continue"
  | "terminal:claude-resume"
  | "terminal:agents"
  | "terminal:maximize"
  | "terminal:hide"
  | "terminal:kill"
  | "theme:light"
  | "theme:dark"
  | "theme:matrix"
  | "theme:system"
  | "lang:es"
  | "lang:en"
  | "help:about"
  | "help:updates"
  | "help:updates-auto";

export const MENU_ACTIONS: ReadonlySet<string> = new Set<MenuAction>([
  "repo:open", "window:new", "terminal:new", "terminal:split", "terminal:dock", "terminal:toggle", "terminal:claude-new", "terminal:claude-continue", "terminal:claude-resume", "terminal:agents", "terminal:maximize", "terminal:hide", "terminal:kill", "theme:light", "theme:dark", "theme:matrix", "theme:system", "lang:es", "lang:en", "help:about", "help:updates", "help:updates-auto",
]);

/**
 * Electron's default menu binds Ctrl+W to "close window" and the editor tabs need it, so the menu is spelled out without that
 * accelerator. The terminal shortcuts are shown but not registered (`registerAccelerator: false`): the page handles those keys itself,
 * and registering them here as well would toggle the panel twice.
 */
export function buildMenuTemplate(send: (action: MenuAction) => void, platform: string = process.platform, autoUpdates = true): MenuItemConstructorOptions[] {
  const go = (action: MenuAction) => () => send(action);
  return [
    ...(platform === "darwin" ? [{ role: "appMenu" } as MenuItemConstructorOptions] : []),
    {
      label: t("Archivo"),
      submenu: [{ label: t("Nuevo proyecto…"), accelerator: "CommandOrControl+Alt+N", click: go("project:new") }, { label: t("Abrir repositorio…"), accelerator: "CommandOrControl+O", click: go("repo:open") }, { label: t("Nueva ventana"), accelerator: "CommandOrControl+Shift+N", click: go("window:new") }, { type: "separator" }, { role: "quit", label: t("Salir") }],
    },
    {
      label: t("Editar"),
      submenu: [
        { role: "undo", label: t("Deshacer") },
        { role: "redo", label: t("Rehacer") },
        { type: "separator" },
        { role: "cut", label: t("Cortar") },
        { role: "copy", label: t("Copiar") },
        { role: "paste", label: t("Pegar") },
        { role: "selectAll", label: t("Seleccionar todo") },
      ],
    },
    {
      label: t("Ver"),
      submenu: [
        // Ctrl+R is "reverse search" in a shell and a reload would kill every terminal: show the keys, do not register them.
        { role: "reload", label: t("Recargar"), registerAccelerator: false },
        { role: "forceReload", label: t("Recargar sin caché"), registerAccelerator: false },
        { role: "toggleDevTools", label: t("Herramientas de desarrollo") },
        { type: "separator" },
        {
          label: t("Tema de color"),
          submenu: [
            { label: t("Claro"), click: go("theme:light") },
            { label: t("Oscuro"), click: go("theme:dark") },
            { label: "Matrix", click: go("theme:matrix") },
            { label: t("Seguir al sistema"), click: go("theme:system") },
          ],
        },
        { type: "separator" },
        {
          label: t("Idioma / Language"),
          submenu: [
            { label: "Español", type: "radio", checked: getLang() === "es", click: go("lang:es") },
            { label: "English", type: "radio", checked: getLang() === "en", click: go("lang:en") },
          ],
        },
        { type: "separator" },
        { role: "resetZoom", label: t("Tamaño original") },
        { role: "zoomIn", label: t("Acercar") },
        { role: "zoomOut", label: t("Alejar") },
        { type: "separator" },
        { role: "togglefullscreen", label: t("Pantalla completa") },
      ],
    },
    {
      label: "Terminal",
      submenu: [
        { label: t("Nueva terminal"), accelerator: "CommandOrControl+Shift+T", registerAccelerator: false, click: go("terminal:new") },
        { label: t("Dividir terminal"), accelerator: "CommandOrControl+Shift+5", registerAccelerator: false, click: go("terminal:split") },
        { label: t("Mostrar u ocultar la terminal"), accelerator: "CommandOrControl+`", registerAccelerator: false, click: go("terminal:toggle") },
        { type: "separator" },
        {
          label: "Claude Code",
          submenu: [
            { label: t("Sesión nueva"), click: go("terminal:claude-new") },
            { label: t("Continuar la última conversación"), click: go("terminal:claude-continue") },
            { label: t("Retomar una conversación…"), click: go("terminal:claude-resume") },
            { type: "separator" },
            { label: t("Invocar un agente…"), click: go("terminal:agents") },
          ],
        },
        { type: "separator" },
        { label: t("Maximizar el panel"), click: go("terminal:maximize") },
        { label: t("Mover el panel (abajo / derecha)"), click: go("terminal:dock") },
        { label: t("Ocultar el panel"), click: go("terminal:hide") },
        { label: t("Terminar la terminal activa"), click: go("terminal:kill") },
      ],
    },
    { label: t("Ventana"), submenu: [{ role: "minimize", label: t("Minimizar") }, { role: "zoom", label: t("Maximizar") }] },
    { label: t("Ayuda"), submenu: [
      { label: t("Buscar actualizaciones…"), click: go("help:updates") },
      { label: t("Buscar actualizaciones automáticamente"), type: "checkbox", checked: autoUpdates, click: go("help:updates-auto") },
      { type: "separator" },
      { label: t("Acerca de MateIDE"), click: go("help:about") },
    ] },
  ];
}
