// Updates from the GitHub releases of the public repository (electron-updater). Nothing is downloaded or installed
// without the person accepting it. Integrity: electron-updater checks the SHA-512 published with each release.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { app, BrowserWindow, dialog, shell, type MessageBoxOptions } from "electron";
import { autoUpdater } from "electron-updater";
import { t } from "../i18n/index.ts";
import { updateMode, type UpdateMode } from "./updatePolicy";

const RELEASES = "https://github.com/maxirossi/mateide/releases";
const FIRST_CHECK_MS = 10_000;
const EVERY_MS = 6 * 60 * 60 * 1000;

function packageType(): string | null {
  try {
    return readFileSync(join(process.resourcesPath, "package-type"), "utf8").trim();
  } catch {
    return null;
  }
}

const mode = (): UpdateMode => updateMode({ packaged: app.isPackaged, platform: process.platform, appImage: Boolean(process.env.APPIMAGE), packageType: packageType() });

const window = () => BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];

async function ask(options: MessageBoxOptions): Promise<number> {
  const full: MessageBoxOptions = { title: "MateIDE", noLink: true, ...options };
  const win = window();
  return (await (win ? dialog.showMessageBox(win, full) : dialog.showMessageBox(full))).response;
}

let busy = false;
let installing = false;
/** A version the person said "later" to is not offered again by the automatic check until the next run. */
let postponed = "";

/** `manual` is the menu item: it always answers, also when there is nothing new or the check failed. */
export async function checkForUpdates(manual: boolean): Promise<void> {
  const how = mode();
  if (how === "off") {
    if (manual) await ask({ type: "info", message: t("Estás usando MateIDE desde el código."), detail: t("Para actualizarlo hacé git pull y volvé a compilar.") });
    return;
  }
  if (busy) return;
  busy = true;
  try {
    const found = await autoUpdater.checkForUpdates();
    const version = found?.isUpdateAvailable ? found.updateInfo.version : null;
    if (!version) {
      if (manual) await ask({ type: "info", message: t("MateIDE está al día."), detail: t("Versión {v}", { v: app.getVersion() }) });
      return;
    }
    if (!manual && version === postponed) return;
    await offer(how, version);
  } catch (e) {
    console.error("update:", e);
    if (manual || installing) await ask({ type: "warning", message: t("No se pudo actualizar MateIDE."), detail: e instanceof Error ? e.message.split("\n")[0] : String(e) });
  } finally {
    busy = false;
  }
}

async function offer(how: UpdateMode, version: string): Promise<void> {
  const accept = how === "install" ? t("Descargar e instalar") : t("Abrir la descarga");
  const choice = await ask({
    type: "info",
    message: t("Hay una versión nueva de MateIDE: {v}", { v: version }),
    detail: t("Tenés la {v}.", { v: app.getVersion() }),
    buttons: [accept, t("Ver novedades"), t("Más tarde")],
    defaultId: 0,
    cancelId: 2,
  });
  const page = `${RELEASES}/tag/v${version}`;
  if (choice === 1 || (choice === 0 && how === "manual")) return void shell.openExternal(page);
  if (choice !== 0) {
    postponed = version;
    return;
  }
  installing = true;
  autoUpdater.autoInstallOnAppQuit = true; // must be set before the download for "on quit" to work
  const progress = (p: { percent: number }) => window()?.setProgressBar(p.percent / 100);
  autoUpdater.on("download-progress", progress);
  try {
    await autoUpdater.downloadUpdate();
  } finally {
    autoUpdater.removeListener("download-progress", progress);
    for (const w of BrowserWindow.getAllWindows()) w.setProgressBar(-1);
  }
  const now = await ask({
    type: "question",
    message: t("La versión {v} está lista para instalar.", { v: version }),
    detail: t("Al reiniciar se cierran las terminales abiertas y lo que esté corriendo en ellas."),
    buttons: [t("Reiniciar ahora"), t("Instalar al salir")],
    defaultId: 1,
    cancelId: 1,
  });
  if (now === 0) autoUpdater.quitAndInstall();
}

/** Checks shortly after start and then every few hours, while the preference is on. */
export function startUpdates(enabled: () => boolean): void {
  if (mode() === "off") return;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.on("error", (e) => console.error("update:", e)); // failures also reject the call that caused them
  const tick = () => {
    if (enabled()) void checkForUpdates(false);
  };
  setTimeout(tick, FIRST_CHECK_MS);
  setInterval(tick, EVERY_MS);
}
