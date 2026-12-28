// What a real run leaves behind for an audit: the prompts sent and answers received, every version of every file the
// agents wrote, machine load and the database rows. Recording only: nothing here changes what the engine does.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Wraps the real provider. The system prompt names the agent that is asking. */
export function recordingProvider(inner, log) {
  return {
    version: () => inner.version(),
    listModels: () => inner.listModels(),
    assertLocalModel: (model, signal) => inner.assertLocalModel(model, signal),
    async chat(request) {
      const entry = {
        seq: log.length + 1, at: new Date().toISOString(), agent: /You are (Mate \w+)/.exec(request.messages[0]?.content)?.[1] ?? "unknown",
        model: request.model, params: request.params, format: request.format ?? null, messages: request.messages,
      };
      log.push(entry);
      const started = Date.now();
      try {
        const reply = await inner.chat(request);
        Object.assign(entry, { response: reply.content, doneReason: reply.doneReason, metrics: reply.metrics, durationMs: Date.now() - started });
        return reply;
      } catch (e) {
        Object.assign(entry, { error: e.message, durationMs: Date.now() - started });
        throw e;
      }
    },
  };
}

const cpu = () => {
  const v = readFileSync("/proc/stat", "utf8").split("\n")[0].trim().split(/\s+/).slice(1).map(Number);
  return { idle: v[3] + v[4], total: v.slice(0, 8).reduce((a, b) => a + b, 0) };
};
const memory = () => {
  const m = Object.fromEntries(readFileSync("/proc/meminfo", "utf8").split("\n").filter(Boolean).map((l) => [l.split(":")[0], Number(l.split(/\s+/)[1])]));
  return { usedMb: Math.round((m.MemTotal - m.MemAvailable) / 1024), swapMb: Math.round((m.SwapTotal - m.SwapFree) / 1024) };
};

/** Whole-machine CPU and memory, sampled while a run is in progress. */
export function sampler(intervalMs = 3000) {
  const samples = [];
  let last = cpu();
  const timer = setInterval(() => {
    const now = cpu();
    samples.push({ at: new Date().toISOString(), cpuPercent: Math.round(100 * (1 - (now.idle - last.idle) / Math.max(1, now.total - last.total))), ...memory() });
    last = now;
  }, intervalMs);
  return {
    stop() {
      clearInterval(timer);
      const stat = (key) => (samples.length ? { average: Math.round(samples.reduce((a, s) => a + s[key], 0) / samples.length), max: Math.max(...samples.map((s) => s[key])) } : null);
      return { samples: samples.length, cpuPercent: stat("cpuPercent"), ramUsedMb: stat("usedMb"), swapUsedMb: stat("swapMb") };
    },
  };
}

export const save = (dir, name, value) => writeFileSync(join(dir, name), typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);

/** Every row of the run's own database: it only ever holds this experiment. */
export function exportDatabase(db) {
  const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type DESC, name").all();
  const rows = Object.fromEntries(tables.filter((t) => t.name.startsWith("ai_") && /CREATE TABLE/.test(t.sql)).map((t) => [t.name, db.prepare(`SELECT * FROM ${t.name}`).all()]));
  return { schema: tables.map((t) => t.sql), rows };
}
