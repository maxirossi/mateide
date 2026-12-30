// Runs the WorkflowLifecycleManager in the app: watches open projects, shows the system notifications and exports evidence.
import { app, BrowserWindow, dialog, ipcMain } from "electron";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunEvent } from "../autonomous/types.ts";
import { engineNotice } from "../lifecycle/engineNotice.ts";
import { evidenceZip } from "../lifecycle/evidence.ts";
import { reconcile } from "../execution/store.ts";
import { WorkflowLifecycleManager, type Notice } from "../lifecycle/manager.ts";
import { fromApp } from "./autonomous";
import { projectDir } from "./claude";
import { nativeSupported, showNative } from "./notify";

const SCAN_MS = 5000;

export interface LifecycleHost {
  openFolder: (dir: string) => void;
  openProjects: () => string[];
  windowFor: (dir: string) => BrowserWindow | null;
}

export function registerLifecycle(host: LifecycleHost): { onEngineEvent: (event: RunEvent, workspace: string) => void; stop: () => void; knows: (root: string) => boolean; analysis: WorkflowLifecycleManager["analysis"] } {
  let target: { root: string; workflow: string } | null = null;
  const open = (notice: Notice) => {
    target = { root: notice.root, workflow: notice.workflow };
    host.openFolder(notice.root);
    host.windowFor(notice.root)?.webContents.send("lifecycle:open", target);
  };
  const manager = new WorkflowLifecycleManager({
    file: join(app.getPath("userData"), "lifecycle.sqlite"),
    projectDir,
    notify: (notice) => void showNative(null, { id: notice.key, key: notice.key, title: notice.title, body: notice.body }, { sound: manager.prefs().sound, onClick: () => open(notice) }),
  });

  const watch = (root: string) => {
    if (root && existsSync(join(root, ".mateide"))) manager.watch(root);
  };
  const scan = () => {
    try {
      for (const root of host.openProjects()) watch(root);
      // Also on start: a run whose process died while MateIDE was closed is closed here.
      for (const root of manager.roots()) reconcile(root);
      manager.scan();
    } catch (err) {
      console.error("lifecycle:", err instanceof Error ? err.message : err);
    }
  };
  const timer = setInterval(scan, SCAN_MS);

  const handle = (channel: string, fn: (...args: unknown[]) => unknown) =>
    ipcMain.handle(channel, (e, ...args) => {
      if (!fromApp(e)) throw new Error("Refused.");
      return fn(...args);
    });
  /** Only workflows MateIDE itself recorded can be named: the screen never passes a path to read. */
  const find = (root: unknown, key: unknown) => manager.list(String(root)).find((w) => w.key === key);

  handle("lifecycle:list", (root) => {
    watch(String(root));
    scan();
    return manager.list(String(root));
  });
  handle("lifecycle:pending", () => {
    const next = target;
    target = null;
    return next;
  });
  handle("lifecycle:prefs", (patch) => (patch ? manager.setPrefs(patch as object) : manager.prefs()));
  handle("lifecycle:test", () =>
    nativeSupported() ? showNative(null, { id: "test", key: "", title: "MateIDE — Notificación de prueba", body: "Las notificaciones de escritorio funcionan." }, { sound: manager.prefs().sound, onClick: () => BrowserWindow.getAllWindows()[0]?.focus() }) : false,
  );
  handle("lifecycle:open-project", (root, key) => {
    const w = find(root, key);
    if (w) host.openFolder(w.root);
    return !!w;
  });
  handle("lifecycle:export", async (root, key) => {
    const w = find(root, key);
    const analysis = w && manager.analysis(w.root, w.sessionId);
    if (!w || !analysis) return null;
    const picked = await dialog.showSaveDialog({ defaultPath: `${w.project}-${w.sessionId.slice(0, 8)}-evidence.zip`, filters: [{ name: "ZIP", extensions: ["zip"] }] });
    if (picked.canceled || !picked.filePath) return null;
    writeFileSync(picked.filePath, evidenceZip(w, analysis));
    return picked.filePath;
  });

  return {
    knows: (root) => host.openProjects().includes(root) || manager.roots().includes(root),
    analysis: (root, sessionId) => manager.analysis(root, sessionId),
    onEngineEvent: (event, workspace) => {
      const notice = engineNotice(event, workspace);
      if (notice) manager.send(notice);
    },
    stop: () => {
      clearInterval(timer);
      manager.close();
    },
  };
}
