// "Generate Execution Audit" in the app. Everything stays in MateIDE's own data folder unless the person exports it.
import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { collectClaude } from "../audit/claudeSource.ts";
import { collectEngine } from "../audit/engineSource.ts";
import type { Annotations, AuditData } from "../audit/model.ts";
import { ExecutionAuditService } from "../audit/service.ts";
import { engineDetail, fromApp } from "./autonomous";
import { projectDir } from "./claude";

const SESSION = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ENGINE = /^engine:([\w-]{1,40})$/;
const EXPORTS = { html: "index.html", markdown: "report.md", json: "audit.json", zip: "audit.zip", ai: "ai-analysis.zip" } as const;

export function registerAudit(knows: (root: string) => boolean): void {
  const service = new ExecutionAuditService();
  const base = () => join(app.getPath("userData"), "audits");
  /** Report folders made in this session, by what was asked. The screen never names a path. */
  const made = new Map<string, string>();

  const annotations = (id: string): Annotations => {
    try {
      return JSON.parse(readFileSync(join(base(), `${id}.annotations.json`), "utf8")) as Annotations;
    } catch {
      return {};
    }
  };
  const collect = (root: string, id: string): AuditData | null => {
    const run = ENGINE.exec(id)?.[1];
    if (run) {
      const detail = engineDetail(run);
      return detail ? collectEngine(detail) : null;
    }
    // Only projects MateIDE already has open or watches can be read.
    return SESSION.test(id) && knows(root) ? collectClaude(root, id, projectDir(root), annotations(id)) : null;
  };
  const folderName = (d: AuditData) => `${d.project.replace(/[^\w.-]/g, "-")}-${d.runId.slice(0, 8)}`;
  const handle = (channel: string, fn: (root: string, id: string, arg: string) => unknown) =>
    ipcMain.handle(channel, (e, root, id, arg) => {
      if (!fromApp(e)) throw new Error("Refused.");
      return fn(String(root), String(id), String(arg ?? ""));
    });

  handle("audit:generate", (root, id) => {
    const data = collect(root, id);
    if (!data) return { ok: false, error: "No hay registros de esa ejecución." };
    const dir = join(base(), folderName(data));
    service.generate(data, dir);
    made.set(`${root}|${id}`, dir);
    return { ok: true };
  });

  handle("audit:view", (root, id) => {
    const dir = made.get(`${root}|${id}`);
    if (!dir) return false;
    // The report holds agent-written text: no preload, no Node, no navigation.
    const win = new BrowserWindow({ width: 1280, height: 860, title: "MateIDE — Execution Audit Report", autoHideMenuBar: true, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (e) => e.preventDefault());
    void win.loadFile(join(dir, "index.html"));
    return true;
  });

  handle("audit:export", async (root, id, kind) => {
    const dir = made.get(`${root}|${id}`);
    const file = EXPORTS[kind as keyof typeof EXPORTS];
    if (!dir || !file || !existsSync(join(dir, file))) return null;
    const picked = await dialog.showSaveDialog({ defaultPath: `${basename(dir)}-${file}` });
    if (picked.canceled || !picked.filePath) return null;
    // index.html shows screenshots from its own folder: exported alone it keeps everything but the images.
    copyFileSync(join(dir, file), picked.filePath);
    return picked.filePath;
  });

  handle("audit:folder", (root, id) => {
    const dir = made.get(`${root}|${id}`);
    if (dir) void shell.openPath(dir);
    return !!dir;
  });
}
