import type { RunEvent } from "../autonomous/types.ts";
// Electron side of Autonomous Mode: the only door between the UI and the engine. Experimental and off by default;
// while it is off nothing is opened, contacted or started.
import { app, BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from "electron";
import { join } from "node:path";
import { Engine } from "../autonomous/engine.ts";
import { OllamaProvider } from "../autonomous/ollama.ts";
import { ClaudeCodeProvider } from "../autonomous/providers/claude-cli.ts";
import { systemThermal } from "../autonomous/thermal.ts";
import { LinuxSandbox } from "../autonomous/sandbox.ts";
import { Store } from "../autonomous/store.ts";
import { projectRegistry } from "./projects";
import { consent } from "./providers";
import { PERMISSION_CHOICES, type AiStatus, type PermissionChoice, type StartRunRequest } from "../autonomous/types.ts";

export interface AutonomousHost {
  onEvent?: (event: RunEvent, workspace: string) => void;
  enabled(): boolean;
  openFolder(dir: string): void;
}

let engine: Engine | null = null;
let listener: ((event: RunEvent, workspace: string) => void) | undefined;
const provider = () => new OllamaProvider();
const sandbox = new LinuxSandbox();

function getEngine(): Engine {
  if (engine) return engine;
  const data = join(app.getPath("userData"), "autonomous");
  engine = new Engine({
    store: new Store(join(data, "ai.sqlite")),
    provider: provider(),
    providers: { "claude-code": new ClaudeCodeProvider() },
    authorized: (id, root) => consent().has(id, root),
    sandbox,
    thermal: systemThermal(),
    dataDir: data,
    projects: (root) => projectRegistry().get(root),
    forbidden: [app.getPath("userData"), app.getAppPath(), process.resourcesPath],
    onEvent: (event) => {
      for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send("ai:event", event);
      const root = engine?.store.getRun(event.runId)?.workspacePath;
      if (root) listener?.(event, root);
    },
  });
  engine.recover();
  return engine;
}

const text = (v: unknown, max: number): string => (typeof v === "string" && v.length <= max ? v : "");

/** Only the app's own page. */
export function fromApp(e: IpcMainInvokeEvent): boolean {
  const url = e.senderFrame?.url ?? "";
  const dev = process.env.ELECTRON_RENDERER_URL;
  return e.senderFrame === e.sender.mainFrame && (url.startsWith("file:") || (!!dev && url.startsWith(dev)));
}

export function registerAutonomous(host: AutonomousHost): void {
  listener = host.onEvent;
  /** Only the app's own page, and only while the feature is on. */
  const handle = (channel: string, fn: (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown) =>
    ipcMain.handle(channel, (e, ...args) => {
      if (!fromApp(e)) throw new Error("Refused.");
      if (!host.enabled()) throw new Error("Autonomous Mode is disabled.");
      return fn(e, ...args);
    });

  ipcMain.handle("ai:enabled", () => host.enabled());

  handle("ai:status", async (): Promise<AiStatus> => {
    const ollama = await (async (): Promise<AiStatus["ollama"]> => {
      try {
        const p = provider();
        return { ok: true, version: await p.version(), models: await p.listModels() };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    })();
    return { ollama, sandbox: await sandbox.probe() };
  });

  handle("ai:pick-workspace", async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const options: Electron.OpenDialogOptions = { properties: ["openDirectory", "createDirectory"] };
    const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    return picked.canceled ? null : (picked.filePaths[0] ?? null);
  });

  handle("ai:start", (_e, raw) => {
    const req = (raw ?? {}) as Partial<StartRunRequest>;
    const number = (v: unknown) => (typeof v === "number" ? v : undefined);
    // The engine validates each of these; the screen is not trusted.
    return getEngine().start({ prompt: typeof req.prompt === "string" ? req.prompt : "", workspace: text(req.workspace, 4096), model: text(req.model, 120), numCtx: number(req.numCtx), provider: req.provider, overrides: req.overrides, maxTurns: number(req.maxTurns), tokenBudget: number(req.tokenBudget) });
  });
  handle("ai:pause", (_e, id) => getEngine().pause(text(id, 40)));
  handle("ai:resume", (_e, id) => getEngine().resume(text(id, 40)));
  handle("ai:cancel", (_e, id) => getEngine().cancel(text(id, 40)));
  handle("ai:decide", (_e, id, choice) => PERMISSION_CHOICES.includes(choice as PermissionChoice) && getEngine().decide(text(id, 40), choice as PermissionChoice));
  handle("ai:detail", (_e, id) => getEngine().detail(text(id, 40)));
  handle("ai:runs", () => getEngine().store.listRuns().map(({ workspaceId: _w, paramsJson: _p, activeMs: _a, ...run }) => run));
  handle("ai:active", () => getEngine().activeRunId);
  handle("ai:permissions", () => getEngine().permissions.list());
  handle("ai:restore", (_e, id) => getEngine().restore(text(id, 40)));
  handle("ai:revoke", (_e, id) => getEngine().permissions.revoke(text(id, 40)));
  handle("ai:open", (_e, id) => {
    const run = getEngine().store.getRun(text(id, 40));
    if (run) host.openFolder(run.workspacePath);
    return !!run;
  });
}

/** A stored run of the automatic loop, for the audit. */
export function engineDetail(runId: string) {
  return getEngine().store.getRun(runId) ? getEngine().detail(runId) : null;
}

export function shutdownAutonomous(): void {
  void engine?.shutdown();
}
