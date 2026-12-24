import { existsSync } from "node:fs";
import { join, relative, isAbsolute } from "node:path";
import { clip, projectDir, readLines, textOf } from "./transcript";
import { t as tr } from "../i18n/index.ts";

// A hand-off for continuing a long session in a fresh one: built from the transcript with no model call, so it is instant, free and
// predictable. It carries the goal, the latest requests, how the last turn ended, the files touched,
// plus the path of the full transcript for anything the new session needs to look up. Local only; it is pasted, never sent anywhere.

type Json = Record<string, any>;

const SESSION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

export type HandoffResult = { ok: true; text: string } | { ok: false; error: string };

/** A real human prompt (not a tool result, reminder or notification); null otherwise. */
function humanText(o: Json): string | null {
  if (o.type !== "user" || o.isSidechain || o.isMeta || o.isCompactSummary) return null;
  const c = o.message?.content;
  if (Array.isArray(c) && c.some((b: Json) => b?.type === "tool_result")) return null;
  const t = textOf(c).trim();
  if (!t || t.startsWith("<system-reminder>") || t.startsWith("<task-notification>") || t.startsWith("[SYSTEM") || t.startsWith("<command-")) return null;
  return t;
}

export function buildHandoff(root: string, cwd: string | null, sessionId: string, contextTokens?: number): HandoffResult {
  if (!SESSION_ID.test(sessionId)) return { ok: false, error: tr("Id de sesión inválido") };
  const file = [cwd, root].filter((x): x is string => !!x).map((d) => join(projectDir(d), `${sessionId}.jsonl`)).find((f) => existsSync(f));
  if (!file) return { ok: false, error: tr("No se encontró el transcript de la sesión") };
  const lines = readLines(file);

  const prompts: string[] = [];
  const edited: string[] = [];
  let title = "";
  let branch = "";
  let lastAssistant = "";
  let endedWith = "";
  for (const o of lines) {
    if (o.type === "ai-title" && o.aiTitle) title = String(o.aiTitle);
    if (typeof o.gitBranch === "string" && o.gitBranch && o.gitBranch !== "HEAD") branch = o.gitBranch;
    const h = humanText(o);
    if (h !== null) {
      prompts.push(h);
      continue;
    }
    if (o.type !== "assistant" || o.isSidechain) continue;
    const content = Array.isArray(o.message?.content) ? o.message.content : [];
    const text = textOf(content).trim();
    if (text) {
      lastAssistant = text;
      endedWith = o.message?.stop_reason ?? endedWith;
    }
    for (const b of content) {
      if (b?.type === "tool_use" && EDIT_TOOLS.has(String(b.name))) {
        const p = String(b.input?.file_path ?? b.input?.notebook_path ?? "");
        if (!p) continue;
        const rel = cwd && isAbsolute(p) ? relative(cwd, p) : p;
        const i = edited.indexOf(rel);
        if (i >= 0) edited.splice(i, 1);
        edited.push(rel); // most recently touched last
      }
    }
  }
  if (prompts.length === 0) return { ok: false, error: tr("La sesión no tiene mensajes para resumir") };

  const out: string[] = [];
  out.push(tr("Retomá el trabajo de una sesión anterior{v} que se cerró por tener demasiado contexto{v2}. Este es el resumen; no repitas lo ya hecho.", { v: title ? tr(" («{v}»)", { v: clip(title, 100) }) : "", v2: contextTokens ? tr(" (~{v}k tokens)", { v: Math.round(contextTokens / 1000) }) : "" }));
  out.push("");
  if (branch) out.push(tr("**Rama:** {branch}", { branch }));
  out.push("", tr("**Objetivo inicial**"), clip(prompts.find((p) => p.length >= 15) ?? prompts[0], 1500)) // a bare "." or "dale" is not a goal;
  if (prompts.length > 1) {
    out.push("", tr("**Últimos pedidos (del más viejo al más nuevo)**"));
    for (const p of prompts.slice(-4)) out.push(`- ${clip(p.replace(/\s+/g, " "), 500)}`);
  }
  if (lastAssistant) out.push("", tr("**Cómo quedó el último turno{v}**", { v: endedWith === "end_turn" ? tr(" (terminó)") : tr(" (quedó en curso)") }), clip(lastAssistant, 2500));
  if (edited.length) out.push("", tr("**Archivos tocados ({n}, los últimos al final)**", { n: edited.length }), ...edited.slice(-25).map((f) => `- ${f}`));
  out.push("", tr("Si necesitás un detalle que falte, el transcript completo está en {file} (leelo solo si hace falta). Antes de seguir, confirmá con `git status` el estado real del repo y decime qué entendiste que falta.", { file }));
  return { ok: true, text: out.join("\n") };
}
