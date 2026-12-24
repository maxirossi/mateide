import type { MenuItemConstructorOptions } from "electron";

// The window's top menu bar. Items that belong to the renderer (terminal, open repo) do not act here: they send an action
// name that the page handles, so the same code runs whether it comes from the menu, a button or a shortcut.

export type MenuAction =
  | "repo:open"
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
  | "theme:system";

export const MENU_ACTIONS: ReadonlySet<string> = new Set<MenuAction>([
  "repo:open", "window:new", "terminal:new", "terminal:split", "terminal:dock", "terminal:toggle", "terminal:claude-new", "terminal:claude-continue", "terminal:claude-resume", "terminal:agents", "terminal:maximize", "terminal:hide", "terminal:kill", "theme:light", "theme:dark", "theme:matrix", "theme:system",
]);

/**
 * Electron's default menu binds Ctrl+W to "close window" and the editor tabs need it, so the menu is spelled out without that
 * accelerator. The terminal shortcuts are shown but not registered (`registerAccelerator: false`): the page handles those keys itself,
 * and registering them here as well would toggle the panel twice.
 */
export function buildMenuTemplate(send: (action: MenuAction) => void, platform: string = process.platform): MenuItemConstructorOptions[] {
  const go = (action: MenuAction) => () => send(action);
  return [
    ...(platform === "darwin" ? [{ role: "appMenu" } as MenuItemConstructorOptions] : []),
    {
      label: "Archivo",
      submenu: [{ label: "Abrir repositorio…", accelerator: "CommandOrControl+O", click: go("repo:open") }, { label: "Nueva ventana", accelerator: "CommandOrControl+Shift+N", click: go("window:new") }, { type: "separator" }, { role: "quit", label: "Salir" }],
    },
    {
      label: "Editar",
      submenu: [
        { role: "undo", label: "Deshacer" },
        { role: "redo", label: "Rehacer" },
        { type: "separator" },
        { role: "cut", label: "Cortar" },
        { role: "copy", label: "Copiar" },
        { role: "paste", label: "Pegar" },
        { role: "selectAll", label: "Seleccionar todo" },
      ],
    },
    {
      label: "Ver",
      submenu: [
        // Ctrl+R is "reverse search" in a shell and a reload would kill every terminal: show the keys, do not register them.
        { role: "reload", label: "Recargar", registerAccelerator: false },
        { role: "forceReload", label: "Recargar sin caché", registerAccelerator: false },
        { role: "toggleDevTools", label: "Herramientas de desarrollo" },
        { type: "separator" },
        {
          label: "Tema de color",
          submenu: [
            { label: "Claro", click: go("theme:light") },
            { label: "Oscuro", click: go("theme:dark") },
            { label: "Matrix", click: go("theme:matrix") },
            { label: "Seguir al sistema", click: go("theme:system") },
          ],
        },
        { type: "separator" },
        { role: "resetZoom", label: "Tamaño original" },
        { role: "zoomIn", label: "Acercar" },
        { role: "zoomOut", label: "Alejar" },
        { type: "separator" },
        { role: "togglefullscreen", label: "Pantalla completa" },
      ],
    },
    {
      label: "Terminal",
      submenu: [
        { label: "Nueva terminal", accelerator: "CommandOrControl+Shift+T", registerAccelerator: false, click: go("terminal:new") },
        { label: "Dividir terminal", accelerator: "CommandOrControl+Shift+5", registerAccelerator: false, click: go("terminal:split") },
        { label: "Mostrar u ocultar la terminal", accelerator: "CommandOrControl+`", registerAccelerator: false, click: go("terminal:toggle") },
        { type: "separator" },
        {
          label: "Claude Code",
          submenu: [
            { label: "Sesión nueva", click: go("terminal:claude-new") },
            { label: "Continuar la última conversación", click: go("terminal:claude-continue") },
            { label: "Retomar una conversación…", click: go("terminal:claude-resume") },
            { type: "separator" },
            { label: "Invocar un agente…", click: go("terminal:agents") },
          ],
        },
        { type: "separator" },
        { label: "Maximizar el panel", click: go("terminal:maximize") },
        { label: "Mover el panel (abajo / derecha)", click: go("terminal:dock") },
        { label: "Ocultar el panel", click: go("terminal:hide") },
        { label: "Terminar la terminal activa", click: go("terminal:kill") },
      ],
    },
    { label: "Ventana", submenu: [{ role: "minimize", label: "Minimizar" }, { role: "zoom", label: "Maximizar" }] },
  ];
}
