import { parentPort } from "node:worker_threads";
import type { DbRequest } from "../../shared";
import { analyzeDb } from "./analyzeDb";

// Worker thread entry: one analysis per message; the main process cancels by terminating the worker.
parentPort?.on("message", (m: { root: string; req: DbRequest }) => {
  try {
    const snapshot = analyzeDb(m.root, m.req, (stage, message, counts) => parentPort?.postMessage({ type: "progress", stage, message, counts }));
    parentPort?.postMessage({ type: "done", snapshot });
  } catch (e) {
    parentPort?.postMessage({ type: "error", message: e instanceof Error ? e.message : String(e) });
  }
});
