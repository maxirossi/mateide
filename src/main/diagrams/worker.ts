import { parentPort } from "node:worker_threads";
import { setLang, type Lang } from "../../i18n/index.ts";
import type { DiagramRequest } from "../../shared";
import { analyze } from "./analyze";

// Worker thread entry: one analysis per message. The main process cancels by terminating the worker.
parentPort?.on("message", (m: { root: string; req: DiagramRequest; lang: Lang }) => {
  setLang(m.lang);
  try {
    const snapshot = analyze(m.root, m.req, (stage, message, counts) => parentPort?.postMessage({ type: "progress", stage, message, counts }));
    parentPort?.postMessage({ type: "done", snapshot });
  } catch (e) {
    parentPort?.postMessage({ type: "error", message: e instanceof Error ? e.message : String(e) });
  }
});
