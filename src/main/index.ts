import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from "electron";
import type { LoadResult } from "../shared";
import { claudeAccount } from "./account";
import { bundledAgents, installAgents, listAgents, repoHasNoAgents } from "./agents";
import { addNote, closeDb, deleteNote, listNotes, openDb, reorderNotes, noteText, setNotePrivate, updateNote } from "./db";
import { approvePr, mergePr, prFileDiff, githubState, prDetail, refreshGithub, reloadGithub, startGithubWatcher, stopGithubWatcher } from "./github";
import { buildMenuTemplate, type MenuAction } from "./menu";
import { folderArg } from "./openArgs";
import { setLang, toLang, type Lang, t } from "../i18n/index.ts";
import { assistantDelete, assistantGet, assistantList, assistantSend, assistantStop, stopAssistant } from "./assistant";
import { listCatalog } from "./catalog";
import { checkHealth } from "./health";
import { refreshPath } from "./env";
import { cancelAll, cancelJob, exportDiagram, openRef, scopesFor, startAnalysis, startExplain, validRoot, validateRequest } from "./diagrams/manager";
import { toMermaid } from "./diagrams/exporter";
import { askDb, cancelAllDb, cancelAsk, cancelDb, exportDb, mermaidFor, openDbRef, startDbAnalysis, validateDbRequest } from "./database/managerDb";
import { loadDb, loadPresentationDb, savePresentationDb, stalenessDb } from "./database/storeDb";
import { deleteSnapshot, listSnapshots, loadPresentation, loadSnapshot, renameSnapshot, savePresentation, staleness } from "./diagrams/store";
import { readMemory } from "./memory";
import { listSessions, liveTasks, loadTrace, stopSession } from "./claude";
import { listRepoFiles, readRepoFile } from "./quickopen";
import { isValidRef, listBranches } from "./source";
import { repoStatus } from "./status";
import { addWorktree, checkoutBranch, syncBranch } from "./sync";
import { DecisionStore } from "./decisionStore";
import { buildHandoff } from "./handoff";
import { matchSessions } from "./matchSessions";
import { nativeSupported, showNative } from "./notify";
import { registerLifecycle } from "./lifecycle";
import { registerExecution } from "./execution";
import { registerAudit } from "./audit";
import { observer } from "./observe/instance";
import { promptHistory } from "./prompts";
import { projectDir } from "./transcript";
import { usageReport } from "./usage";
import { adoptWorkspace, archiveWorkspace, createWorkspace, diagnoseWorkspace, knownWorkspace, listWorkspaces, otherWorktrees, previewCreate, repairWorkspace, workspaceChanges } from "./workspaces";
import { nextZoom, savedZoom, zoomAction } from "./zoom";
import { checkForUpdates, startUpdates } from "./updater";
import { registerAutonomous, shutdownAutonomous } from "./autonomous";
import { isManagedClaudeCommand, refusalCommand } from "../billing/claudeGate.ts";
import { managedClaude, registerBilling } from "./billing";
import { registerProjects } from "./projects";
import { registerProviders } from "./providers";
import { createTerminal, foreground, killAll, killOwned, killTerminal, npmScripts, resizeTerminal, writeTerminal } from "./terminal";

// MATEIDE_USER_DATA points the app at a separate data folder (tests, screenshots) so real notes and settings are never touched.
app.setPath("userData", process.env.MATEIDE_USER_DATA || join(app.getPath("appData"), "MateIDE"));
// Windows groups the taskbar icon and names notifications by this id (the installer registers the same one).
if (process.platform === "win32") app.setAppUserModelId("com.matelabs.mateide");

const settingsPath = () => join(app.getPath("userData"), "settings.json");

type Settings = { lastRepo?: string; agentsOfferDismissed?: string[]; zoom?: number; lang?: Lang; checkUpdates?: boolean; ai?: { autonomousMode?: { enabled?: boolean } } };

function readSettings(): Settings {
  try {
    return JSON.parse(readFileSync(settingsPath(), "utf8"));
  } catch {
    return {};
  }
}

const autoUpdates = () => readSettings().checkUpdates !== false;
/** Experimental, off by default: settings.json `ai.autonomousMode.enabled`, or MATEIDE_AUTONOMOUS=1 while developing. */
const autonomousEnabled = () => process.env.MATEIDE_AUTONOMOUS === "1" || readSettings().ai?.autonomousMode?.enabled === true;
const readLastRepo = () => readSettings().lastRepo ?? null;

/** Repo each window has open, so a reloaded window gets its own back and a new window does not start on the other one's. */
const windowRepo = new Map<number, string>();
const freshWindows = new Set<number>();

function writeSettings(patch: Settings): void {
  try {
    writeFileSync(settingsPath(), JSON.stringify({ ...readSettings(), ...patch }));
  } catch {
    /* losing a remembered preference is harmless */
  }
}

function rememberRepo(root: string, owner?: number): void {
  if (owner !== undefined && windowRepo.get(owner) !== root) {
    windowRepo.set(owner, root);
    void refreshGithub(); // the GitHub account follows the repository
  }
  writeSettings({ lastRepo: root });
}

const refArg = (v: unknown): string | null => (typeof v === "string" && isValidRef(v) ? v : null);

function load(root: string, ref: string | null = null, owner?: number): LoadResult {
  try {
    if (!statSync(root).isDirectory()) return { ok: false, error: t("La ruta no es una carpeta.") };
  } catch {
    return { ok: false, error: t("La carpeta no existe.") };
  }
  rememberRepo(root, owner);
  return { ok: true, snapshot: { root, ref } };
}

/** App icon (resources/icon.png; icon.ico and icon.icns are there for the installers). In dev the app path is the project folder. */
const ICON = join(app.getAppPath(), "resources", "icon.png");

/**
 * The AppImage launcher adds --no-sandbox by itself where unprivileged user namespaces are restricted (Ubuntu 23.10+).
 * MateIDE never runs like that without the person agreeing to it.
 */
function sandboxAccepted(): boolean {
  if (process.platform !== "linux" || !process.env.APPIMAGE || !app.commandLine.hasSwitch("no-sandbox")) return true;
  return dialog.showMessageBoxSync({
    type: "warning",
    title: "MateIDE",
    message: t("Este sistema no permite el sandbox de Chromium a la AppImage."),
    detail: t("Sin sandbox, MateIDE tiene menos aislamiento. Recomendado: instalar el paquete .deb, que funciona con sandbox. Ver TROUBLESHOOTING en el repositorio."),
    buttons: [t("Salir"), t("Continuar sin sandbox")],
    defaultId: 0,
    cancelId: 0,
  }) === 1;
}

/** A second window starts empty (pick a repo) instead of reopening the last one, so two projects can be side by side. */
function createWindow(fresh = false, repo?: string): void {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    title: "MateIDE",
    icon: ICON,
    show: false, // shown once the page has painted with the saved theme, so there is no white flash
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.once("ready-to-show", () => win.show());
  // The window only ever shows the app itself: no popups and no navigation away (links go through "open:external").
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event, url) => {
    if (url !== win.webContents.getURL()) event.preventDefault();
  });
  // Never leave an invisible window if the page fails to load.
  win.webContents.once("did-fail-load", () => win.show());
  // The zoom level is remembered between runs.
  win.webContents.on("did-finish-load", () => win.webContents.setZoomLevel(savedZoom(readSettings().zoom)));
  win.webContents.on("before-input-event", (event, input) => {
    const action = zoomAction(input);
    if (!action) return;
    event.preventDefault(); // also stops the menu accelerator, so one key press zooms once
    const level = nextZoom(win.webContents.getZoomLevel(), action);
    win.webContents.setZoomLevel(level);
    writeSettings({ zoom: level });
  });
  const id = win.webContents.id;
  if (fresh) freshWindows.add(id);
  if (repo) windowRepo.set(id, repo); // this window opens straight on that folder
  win.on("closed", () => {
    windowRepo.delete(id);
    freshWindows.delete(id);
  });
  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void win.loadFile(join(__dirname, "../renderer/index.html"));
  }
}

/** A folder asked for from outside (`matecode`, a drop on the Dock): its window if it is already open, a new one otherwise. */
function openFolder(dir: string): void {
  const open = BrowserWindow.getAllWindows().find((w) => windowRepo.get(w.webContents.id) === dir);
  if (!open) {
    writeSettings({ lastRepo: dir });
    return createWindow(false, dir);
  }
  focusWindow(open);
}

function focusWindow(win: BrowserWindow): void {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// AppImage changes the working directory and keeps the original one in OWD.
let launchFolder = folderArg(process.argv, process.env.OWD || process.cwd(), Boolean(process.defaultApp));
// One process per data folder: a second launch hands its folder to the first one and leaves.
const primary = app.requestSingleInstanceLock({ folder: launchFolder });
if (!primary) app.exit(0);
app.on("second-instance", (_e, _argv, _cwd, data) => {
  if (!app.isReady()) return;
  const folder = (data as { folder?: string | null } | null)?.folder;
  if (folder) return openFolder(folder);
  const win = BrowserWindow.getAllWindows()[0];
  if (win) focusWindow(win);
  else createWindow();
});
// macOS: a folder dropped on the Dock icon or `open -a MateIDE <folder>`; it can arrive before the app is ready.
app.on("open-file", (event, path) => {
  event.preventDefault();
  if (app.isReady()) openFolder(path);
  else launchFolder = path;
});

/** Saves the language, rebuilds the menu and tells every window. */
function changeLang(lang: Lang): void {
  setLang(lang);
  writeSettings({ lang });
  installMenu();
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send("lang:changed", lang);
}

/** The top menu; actions that belong to the page (terminal, open repo) are sent to the focused window. */
function installMenu(): void {
  const send = (action: MenuAction) => {
    if (action === "window:new") return createWindow(true);
    if (action === "help:updates") return void checkForUpdates(true);
    if (action === "help:updates-auto") {
      writeSettings({ checkUpdates: !autoUpdates() });
      return installMenu();
    }
    if (action === "lang:es" || action === "lang:en") return changeLang(action === "lang:en" ? "en" : "es");
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    if (win && !win.isDestroyed()) win.webContents.send("app:menu", action);
  };
  Menu.setApplicationMenu(Menu.buildFromTemplate(buildMenuTemplate(send, process.platform, autoUpdates())));
}

app.whenReady().then(async () => {
  if (!primary) return;
  await refreshPath(); // before anything looks for git, gh or claude
  setLang(toLang(readSettings().lang));
  if (!sandboxAccepted()) return app.quit();
  ipcMain.on("app:boot", (e) => (e.returnValue = { lang: toLang(readSettings().lang), version: app.getVersion() }));
  ipcMain.handle("lang:set", (_e, value) => changeLang(toLang(value)));
  const lifecycle = registerLifecycle({
    openFolder: (dir) => openFolder(dir),
    openProjects: () => [...new Set(windowRepo.values())],
    windowFor: (dir) => BrowserWindow.getAllWindows().find((w) => windowRepo.get(w.webContents.id) === dir) ?? null,
  });
  app.on("will-quit", lifecycle.stop);
  registerAudit(lifecycle.knows);
  registerExecution(lifecycle.knows, lifecycle.analysis);
  registerAutonomous({ enabled: autonomousEnabled, openFolder: (dir) => openFolder(dir), onEvent: lifecycle.onEngineEvent });
  registerProviders();
  registerBilling();
  registerProjects({ enableAutonomous: () => writeSettings({ ai: { autonomousMode: { enabled: true } } }) });
  installMenu();
  if (process.platform === "darwin") app.dock?.setIcon(ICON);
  openDb(join(app.getPath("userData"), "mateide.sqlite"));
  ipcMain.handle("open:external", async (_e, url: string) => {
    if (typeof url === "string" && (url.startsWith("https://github.com/") || url === "https://matelabs.site")) await shell.openExternal(url);
  });
  ipcMain.handle("claude:account", () => claudeAccount());
  ipcMain.handle("live:tasks", (_e, root) => liveTasks(String(root)));
  ipcMain.handle("live:stop", async (_e, root, id, cwd) => {
    const r = await stopSession(String(id), String(cwd ?? ""));
    if (r.ok) observer.markStopped(String(root), String(id)); // remembered per repo, worktree and session; it never hides a later run
    return r;
  });
  // Observation: each window subscribes to a repo (before asking for the snapshot); updates are pushed to the subscribers only.
  const observeSubs = new Map<string, () => void>();
  ipcMain.handle("observe:subscribe", (e, root) => {
    const sender = e.sender;
    const key = `${sender.id}|${String(root)}`;
    observeSubs.get(key)?.();
    const off = observer.subscribe(String(root), (ev) => { if (!sender.isDestroyed()) sender.send("observe:event", ev); });
    observeSubs.set(key, off);
    sender.once("destroyed", () => { off(); observeSubs.delete(key); });
    return { ok: true };
  });
  ipcMain.handle("observe:unsubscribe", (e, root) => {
    const key = `${e.sender.id}|${String(root)}`;
    observeSubs.get(key)?.();
    observeSubs.delete(key);
  });
  ipcMain.handle("observe:snapshot", (_e, root) => observer.snapshot(String(root)));
  ipcMain.handle("observe:detail", (_e, root, key, agentId) => observer.detail(String(root), String(key), String(agentId)));
  // Decision Center personal state: one store in this process, so every window reads and writes the same records (see decisionStore.ts).
  const decisions = new DecisionStore(join(app.getPath("userData"), "decisions"));
  const validWatchRoot = (e: Electron.IpcMainInvokeEvent, root: unknown): string | null => {
    if (BrowserWindow.fromWebContents(e.sender) === null || typeof root !== "string") return null;
    return root.startsWith("/") || /^[A-Za-z]:[\\/]/.test(root) ? root : null;
  };
  ipcMain.handle("decisions:list", (e, root) => {
    const r = validWatchRoot(e, root);
    return r ? decisions.view(r) : { root: String(root), rev: 0, records: [], readOnly: true, problem: t("Ruta inválida.") };
  });
  ipcMain.handle("decisions:op", (e, root, op) => {
    const r = validWatchRoot(e, root);
    if (!r || typeof op !== "object" || op === null) return { ok: false, code: "invalid", message: t("Solicitud inválida.") };
    const { result, change } = decisions.apply(r, op);
    if (change) for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send("decisions:changed", change);
    return result;
  });
  ipcMain.handle("handoff:build", (_e, root, cwd, id, tokens) => buildHandoff(String(root), typeof cwd === "string" ? cwd : null, String(id), typeof tokens === "number" ? tokens : undefined));
  ipcMain.handle("prompts:list", async (_e, root) => promptHistory(String(root), await otherWorktrees(String(root)).catch(() => [])));
  ipcMain.handle("usage:report", (_e, root) => usageReport(String(root)));
  ipcMain.handle("notify:support", () => ({ supported: nativeSupported() }));
  ipcMain.handle("notify:native", (e, payload) => showNative(e.sender, payload));
  // Workspaces: cards over the git worktrees of the opened repo.
  ipcMain.handle("ws:list", (e, root) => listWorkspaces(String(root), e.sender.id));
  ipcMain.handle("ws:changes", (_e, root, path) => workspaceChanges(String(root), path));
  ipcMain.handle("ws:adopt", (_e, root, path, name) => adoptWorkspace(String(root), path, name).finally(() => observer.invalidate(String(root))));
  ipcMain.handle("ws:archive", (_e, root, id, archived) => archiveWorkspace(String(root), id, archived === true).finally(() => observer.invalidate(String(root))));
  ipcMain.handle("ws:create-preview", (_e, root, req) => previewCreate(String(root), req));
  ipcMain.handle("ws:create", (_e, root, req) => createWorkspace(String(root), req).finally(() => observer.invalidate(String(root))));
  ipcMain.handle("ws:repair", (_e, root, id, newPath) => repairWorkspace(String(root), id, newPath).finally(() => observer.invalidate(String(root))));
  ipcMain.handle("ws:diagnose", (e, root, id) => diagnoseWorkspace(String(root), id, e.sender.id));
  ipcMain.handle("ws:pick-folder", async () => {
    const picked = await dialog.showOpenDialog({ properties: ["openDirectory", "createDirectory"] });
    return picked.canceled || picked.filePaths.length === 0 ? null : picked.filePaths[0];
  });
  ipcMain.handle("ws:open", async (_e, root, path) => {
    const dir = await knownWorkspace(String(root), path);
    if (!dir) return { ok: false, error: t("Ese worktree no está en el inventario del repo.") };
    createWindow(false, dir);
    return { ok: true };
  });
  ipcMain.handle("trace:list", (_e, root) => listSessions(String(root)));
  ipcMain.handle("trace:load", (_e, root, id) => loadTrace(String(root), String(id)));
  // Diagramas: every handler validates who is asking (our own window), the repo root and the ids before touching anything.
  const ownWindow = (e: Electron.IpcMainInvokeEvent) => BrowserWindow.fromWebContents(e.sender) !== null;
  const workerPath = () => join(__dirname, "diagramWorker.js");
  const withRoot = <T,>(e: Electron.IpcMainInvokeEvent, root: unknown, fail: T, fn: (r: string) => T): T => {
    const r = ownWindow(e) ? validRoot(root) : null;
    return r ? fn(r) : fail;
  };
  ipcMain.handle("diagram:scopes", (e, root) => withRoot(e, root, [], (r) => scopesFor(r)));
  ipcMain.handle("diagram:start", (e, root, req) => withRoot(e, root, { error: t("Repositorio inválido.") }, (r) => {
    const v = validateRequest(req);
    return typeof v === "string" ? { error: v } : startAnalysis(e.sender, r, v, workerPath());
  }));
  ipcMain.handle("diagram:explain", (e, root, id) => withRoot(e, root, { error: t("Repositorio inválido.") }, (r) => {
    const s = loadSnapshot(r, String(id));
    return s ? startExplain(e.sender, r, s) : { error: t("El diagrama no existe.") };
  }));
  ipcMain.handle("diagram:cancel", (e, jobId) => {
    if (ownWindow(e)) cancelJob(String(jobId));
  });
  ipcMain.handle("diagram:list", (e, root) => withRoot(e, root, [], (r) => listSnapshots(r)));
  ipcMain.handle("diagram:get", (e, root, id) => withRoot(e, root, { ok: false, error: t("Repositorio inválido.") }, (r) => {
    const snapshot = loadSnapshot(r, String(id));
    return snapshot ? { ok: true, snapshot, presentation: loadPresentation(r, snapshot.id), stale: staleness(r, snapshot) } : { ok: false, error: t("No se pudo leer el diagrama guardado (no existe o es de otra versión).") };
  }));
  ipcMain.handle("diagram:rename", (e, root, id, title) => withRoot(e, root, false, (r) => renameSnapshot(r, String(id), String(title))));
  ipcMain.handle("diagram:delete", (e, root, id) => withRoot(e, root, [], (r) => (deleteSnapshot(r, String(id)), listSnapshots(r))));
  ipcMain.handle("diagram:presentation", (e, root, id, p) => withRoot(e, root, false, (r) => savePresentation(r, String(id), p)));
  ipcMain.handle("diagram:openref", (e, root, id, ev) => withRoot(e, root, { ok: false, error: t("Repositorio inválido.") }, (r) => {
    const s = loadSnapshot(r, String(id));
    return s ? openRef(r, s, String(ev)) : { ok: false, error: t("El diagrama no existe.") };
  }));
  ipcMain.handle("diagram:mermaid", (e, root, id, inf) => withRoot(e, root, { ok: false, error: t("Repositorio inválido.") }, (r) => {
    const s = loadSnapshot(r, String(id));
    return s ? { ok: true, text: toMermaid(s, inf === true) } : { ok: false, error: t("El diagrama no existe.") };
  }));
  ipcMain.handle("diagram:export", async (e, root, id, format, inf) => {
    const r = ownWindow(e) ? validRoot(root) : null;
    const s = r ? loadSnapshot(r, String(id)) : null;
    if (!s || (format !== "json" && format !== "mermaid")) return { ok: false, error: t("No se pudo exportar: diagrama o formato inválido.") };
    return exportDiagram(s, format, inf === true);
  });
  ipcMain.handle("db:start", (e, root, req) => withRoot(e, root, { error: t("Repositorio inválido.") }, (r) => {
    const v = validateDbRequest(req);
    return typeof v === "string" ? { error: v } : startDbAnalysis(e.sender, r, v, join(__dirname, "dbWorker.js"));
  }));
  ipcMain.handle("db:cancel", (e, jobId) => {
    if (ownWindow(e)) { cancelDb(String(jobId)); cancelAsk(String(jobId)); }
  });
  ipcMain.handle("db:get", (e, root) => withRoot<import("../shared").DbGetResult>(e, root, { ok: false, error: t("Repositorio inválido.") }, (r) => {
    const snapshot = loadDb(r);
    return snapshot ? { ok: true, snapshot, presentation: loadPresentationDb(r), stale: stalenessDb(r, snapshot) } : { ok: false, error: t("Todavía no hay un esquema reconstruido para este repositorio."), none: true };
  }));
  ipcMain.handle("db:presentation", (e, root, p) => withRoot(e, root, false, (r) => savePresentationDb(r, p)));
  ipcMain.handle("db:openref", (e, root, ref) => withRoot(e, root, { ok: false, error: t("Repositorio inválido.") }, (r) => {
    const s = loadDb(r);
    return s && ref && typeof ref.file === "string" ? openDbRef(r, s, ref) : { ok: false, error: t("No hay un análisis guardado.") };
  }));
  ipcMain.handle("db:mermaid", (e, root, chainId) => withRoot(e, root, { ok: false, error: t("Repositorio inválido.") }, (r) => {
    const s = loadDb(r);
    const text = s ? mermaidFor(s, typeof chainId === "string" ? chainId : null) : null;
    return text ? { ok: true, text } : { ok: false, error: t("No hay tablas para exportar.") };
  }));
  ipcMain.handle("db:export", async (e, root, format, chainId) => {
    const r = ownWindow(e) ? validRoot(root) : null;
    const s = r ? loadDb(r) : null;
    if (!s || (format !== "json" && format !== "mermaid")) return { ok: false, error: t("No se pudo exportar: no hay análisis o el formato es inválido.") };
    return exportDb(s, format, typeof chainId === "string" ? chainId : null);
  });
  ipcMain.handle("db:ask", async (e, root, jobId, question) => {
    const r = ownWindow(e) ? validRoot(root) : null;
    const s = r ? loadDb(r) : null;
    if (!r || !s) return { ok: false, error: t("No hay un esquema reconstruido para consultar.") };
    return askDb(r, s, null, String(jobId), String(question));
  });
  ipcMain.handle("assistant:list", (_e, root) => assistantList(String(root)));
  ipcMain.handle("assistant:get", (_e, root, id) => assistantGet(String(root), String(id)));
  ipcMain.handle("assistant:send", (e, root, convId, text) => assistantSend(e.sender, String(root), convId ? String(convId) : null, String(text)));
  ipcMain.handle("assistant:stop", (_e, convId) => assistantStop(String(convId)));
  ipcMain.handle("assistant:delete", (_e, root, id) => assistantDelete(String(root), String(id)));
  ipcMain.handle("memory:read", (_e, root) => readMemory(String(root)));
  ipcMain.handle("catalog:list", (_e, root, ref) => listCatalog(String(root), refArg(ref)));
  ipcMain.handle("health:run", async (_e, root, ref) => {
    await refreshPath(); // "check again" must see a tool installed after MateIDE started
    return checkHealth(String(root), refArg(ref));
  });
  ipcMain.handle("repo:last", (e) => windowRepo.get(e.sender.id) ?? (freshWindows.has(e.sender.id) ? null : readLastRepo()));
  ipcMain.handle("repo:load", (e, root: string, ref) => load(String(root), refArg(ref), e.sender.id));
  ipcMain.handle("repo:agents", (_e, root, ref) => listAgents(String(root), refArg(ref)));
  const AGENT_TEMPLATES = join(app.getAppPath(), "resources", "agents");
  ipcMain.handle("repo:bundled-agents", (_e, root) => bundledAgents(AGENT_TEMPLATES, String(root)));
  // Offer to install MateIDE's agents: only for a repo with no agents at all that the user has not said "Ahora no" to.
  ipcMain.handle("repo:agents-offer", (_e, root) => repoHasNoAgents(String(root)) && !(readSettings().agentsOfferDismissed ?? []).includes(String(root)));
  ipcMain.handle("repo:agents-offer-dismiss", (_e, root) => {
    const dismissed = new Set(readSettings().agentsOfferDismissed ?? []);
    dismissed.add(String(root));
    try {
      writeFileSync(settingsPath(), JSON.stringify({ ...readSettings(), agentsOfferDismissed: [...dismissed] }));
      return true;
    } catch {
      return false;
    }
  });
  ipcMain.handle("repo:install-agents", (_e, root, overwrite) => installAgents(AGENT_TEMPLATES, String(root), overwrite === true));
  ipcMain.handle("gh:state", (e) => githubState(e.sender.id));
  ipcMain.handle("gh:refresh", (e) => reloadGithub(e.sender.id));
  ipcMain.handle("gh:pr-detail", (e, repo, number) => prDetail(e.sender.id, String(repo), Number(number)));
  ipcMain.handle("gh:pr-file-diff", (e, repo, number, path) => prFileDiff(e.sender.id, String(repo), Number(number), String(path)));
  ipcMain.handle("gh:pr-merge", async (e, repo, number) => {
    const r = await mergePr(e.sender.id, String(repo), Number(number));
    if (r.ok) void refreshGithub();
    return r;
  });
  ipcMain.handle("gh:pr-approve", async (e, repo, number) => {
    const r = await approvePr(e.sender.id, String(repo), Number(number));
    if (r.ok) void refreshGithub();
    return r;
  });
  ipcMain.handle("notes:add", (_e, root, note) => addNote(String(root), note));
  ipcMain.handle("notes:list", (_e, root, query) => listNotes(String(root), String(query ?? "")));
  ipcMain.handle("notes:update", (_e, root, id, patch) => updateNote(String(root), Number(id), { title: String(patch?.title ?? ""), text: String(patch?.text ?? "") }));
  ipcMain.handle("notes:reveal", (_e, root, id) => noteText(String(root), Number(id)));
  ipcMain.handle("notes:set-private", (_e, root, id, isPrivate) => setNotePrivate(String(root), Number(id), isPrivate === true));
  ipcMain.handle("notes:reorder", (_e, root, ids) => reorderNotes(String(root), Array.isArray(ids) ? ids.map(Number).filter(Number.isInteger) : []));
  ipcMain.handle("notes:delete", (_e, root, id) => deleteNote(String(root), Number(id)));
  ipcMain.handle("repo:files", (_e, root, ref) => listRepoFiles(String(root), refArg(ref)));
  ipcMain.handle("repo:readfile", (_e, root, ref, path) => readRepoFile(String(root), refArg(ref), String(path)));
  // Integrated terminal. Terminals belong to the window that created them and die with it (or when the page reloads).
  const guarded = new Set<number>();
  ipcMain.handle("term:create", (e, req) => {
    if (!guarded.has(e.sender.id)) {
      guarded.add(e.sender.id);
      const owner = e.sender.id;
      e.sender.once("destroyed", () => {
        killOwned(owner);
        guarded.delete(owner);
      });
    }
    const open = (request: typeof req) =>
      createTerminal(e.sender.id, request, (ev) => {
        if (!e.sender.isDestroyed()) e.sender.send("term:event", ev);
      });
    if (!isManagedClaudeCommand(req?.command)) return open(req);
    return managedClaude(req.cwd).then((error) => open(error ? { ...req, command: refusalCommand(error) } : req));
  });
  ipcMain.handle("term:write", (e, id, data) => writeTerminal(e.sender.id, String(id), data));
  ipcMain.handle("term:resize", (e, id, cols, rows) => resizeTerminal(e.sender.id, String(id), Number(cols), Number(rows)));
  ipcMain.handle("term:kill", (e, id) => killTerminal(e.sender.id, String(id)));
  // A saved Claude tab resumes only if its conversation was written (a tab closed before the first prompt has no transcript).
  ipcMain.handle("term:session-exists", (_e, cwd, id) => typeof cwd === "string" && typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id) && existsSync(join(projectDir(cwd), `${id}.jsonl`)));
  // Saved Claude tabs with no known id: which conversation each one was showing.
  ipcMain.handle("term:match-sessions", (_e, cwd, screens, taken) =>
    typeof cwd === "string" && Array.isArray(screens) ? matchSessions(cwd, screens.map(String), Array.isArray(taken) ? taken.map(String) : []) : []);
  ipcMain.handle("term:reset", (e) => killOwned(e.sender.id));
  ipcMain.handle("term:foreground", (e, id) => foreground(e.sender.id, String(id)));
  ipcMain.handle("term:scripts", (_e, root) => npmScripts(String(root)));
  ipcMain.handle("repo:status", (_e, root, ref) => repoStatus(String(root), refArg(ref)));
  ipcMain.handle("repo:checkout", async (_e, root: string, ref) => {
    const r = refArg(ref);
    return r ? checkoutBranch(String(root), r) : { ok: false, message: t("Branch no válido."), command: null };
  });
  // Optional: a separate working folder for a branch, opened in its own window (the current window is left as it is).
  ipcMain.handle("repo:worktree", async (_e, root: string, ref) => {
    const r = refArg(ref);
    if (!r) return { ok: false, message: t("Branch no válido."), path: null, created: false, command: null };
    const res = await addWorktree(String(root), r);
    if (res.ok && res.path) createWindow(false, res.path);
    return res;
  });
  ipcMain.handle("repo:sync", async (_e, root: string, ref) => syncBranch(String(root), refArg(ref)));
  ipcMain.handle("repo:branches", (_e, root: string) => listBranches(String(root)));
  ipcMain.handle("repo:pick", async (e) => {
    const picked = await dialog.showOpenDialog({ properties: ["openDirectory"] });
    if (picked.canceled || picked.filePaths.length === 0) return null;
    return load(picked.filePaths[0], null, e.sender.id);
  });
  if (launchFolder) openFolder(launchFolder);
  else createWindow();
  startGithubWatcher((id) => windowRepo.get(id));
  startUpdates(autoUpdates);
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("will-quit", () => {
  stopGithubWatcher();
  killAll();
  stopAssistant();
  shutdownAutonomous();
  cancelAll();
  cancelAllDb();
  closeDb();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
