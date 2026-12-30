// IPC of the Execution view. The screen names a project MateIDE already knows and a run id; it never passes a path to read.
import { ipcMain } from "electron";
import { cancelPause, listRuns, reconcile, requestPause, savePlan, snapshot } from "../execution/store.ts";
import type { TaskEdit } from "../execution/model.ts";
import type { SessionAnalysis } from "../lifecycle/analyze.ts";
import { fromApp } from "./autonomous";

export function registerExecution(knows: (root: string) => boolean, analysis: (root: string, sessionId: string) => SessionAnalysis | null): void {
  const handle = (channel: string, fn: (root: string, ...args: unknown[]) => unknown) =>
    ipcMain.handle(channel, (e, root, ...args) => {
      if (!fromApp(e) || typeof root !== "string" || !knows(root)) throw new Error("Refused.");
      return fn(root, ...args);
    });
  handle("execution:list", (root) => {
    reconcile(root);
    return listRuns(root);
  });
  handle("execution:snapshot", (root, key, since) => {
    reconcile(root);
    return snapshot(root, String(key), Number(since) || 0, (id) => analysis(root, id));
  });
  handle("execution:pause", (root, key) => requestPause(root, String(key)));
  handle("execution:cancel-pause", (root, key) => cancelPause(root, String(key)));
  handle("execution:save-plan", (root, key, version, edits, confirmReplace) =>
    savePlan(root, String(key), Number(version), (Array.isArray(edits) ? edits : []).slice(0, 200) as TaskEdit[], confirmReplace === true));
}
