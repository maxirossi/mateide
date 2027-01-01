// IPC of the Execution view. The screen names a project MateIDE already knows and a run id; it never passes a path to read.
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { BrowserWindow, dialog, ipcMain } from "electron";
import { checkTrace, toMermaid, traceRun } from "../execution/trace.ts";
import { filterEdges, isFiltered, LIMITS, NO_FILTER, parseTrace, readTrace, type Filter } from "../execution/traceView.ts";
import { t } from "../i18n/index.ts";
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
  // The graph. Reading never writes to the database; a file comes only from the person's own choice in a dialog.
  handle("execution:trace", (root, key) => {
    try {
      const read = readTrace(traceRun(root, String(key)));
      return read.ok ? read : { ok: false, error: read.error === "schema" ? "no_data" : read.error };
    } catch {
      return { ok: false, error: "read_failed" };
    }
  });
  ipcMain.handle("execution:import-trace", async (e) => {
    if (!fromApp(e)) throw new Error("Refused.");
    const options: Electron.OpenDialogOptions = { title: t("Abrir un grafo exportado"), properties: ["openFile"], filters: [{ name: "mateide.trace JSON", extensions: ["json"] }] };
    const window = BrowserWindow.fromWebContents(e.sender);
    const picked = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    const file = picked.filePaths[0];
    if (picked.canceled || !file) return null;
    try {
      const info = statSync(file);
      if (!info.isFile() || info.size > LIMITS.bytes) return { ok: false, error: "too_large" };
      const read = parseTrace(readFileSync(file, "utf8"));
      return read.ok ? { ...read, name: basename(file).slice(0, 120) } : read;
    } catch {
      return { ok: false, error: "read_failed" };
    }
  });
  ipcMain.handle("execution:export-trace", async (e, source: unknown, request: { format?: string; view?: boolean; filter?: Filter }) => {
    if (!fromApp(e)) throw new Error("Refused.");
    // What the screen sends back is checked like a file: it is data, not something to trust.
    const read = readTrace(source);
    if (!read.ok) return { ok: false, error: read.error };
    const format = request?.format === "mermaid" ? "mermaid" : "json";
    const filter: Filter = request?.view ? { ...NO_FILTER, ...request.filter } : NO_FILTER;
    const trace = { ...read.trace, edges: filterEdges(read.trace.edges, filter) };
    if (checkTrace(trace).length) return { ok: false, error: "sensitive" };
    const note = isFiltered(filter) ? `%% filtered view: ${read.trace.edges.length - trace.edges.length} relations left out, no node left out\n` : "";
    const text = format === "json" ? `${JSON.stringify(trace, null, 2)}\n` : `${note}${toMermaid(trace)}`;
    const options: Electron.SaveDialogOptions = { title: t("Exportar grafo"), defaultPath: `trace${request?.view ? "-view" : ""}.${format === "json" ? "json" : "mmd"}` };
    const window = BrowserWindow.fromWebContents(e.sender);
    const picked = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
    if (picked.canceled || !picked.filePath) return null;
    try {
      writeFileSync(picked.filePath, text);
      return { ok: true };
    } catch {
      return { ok: false, error: "write_failed" };
    }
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
