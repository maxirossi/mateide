import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { app, type WebContents } from "electron";
import type { AssistantConversation, AssistantEvent, AssistantMessage, AssistantSummary } from "../shared";
import { t, getLang } from "../i18n/index.ts";

// "Asistente": a chat about the opened repo (how it is built, where something lives, how to run or change it).
// Every answer is a `claude -p` run with the repo as working directory, so the code, CLAUDE.md, .claude/ and the docs are
// its context. It is read-only: it can read and search files, never edit them or run commands, and it never
// reads files that look like secrets. Conversations are kept in the app's userData, per repository, and continue the same
// Claude session so follow-up questions keep their context.

export const TOOLS_ALLOWED = ["Read", "Grep", "Glob"];
export const TOOLS_DENIED = ["Bash", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch", "Read(**/.env*)", "Read(**/*.pem)", "Read(**/*.key)", "Read(**/*secret*)", "Read(**/*credential*)", "Read(**/id_rsa*)"];
const TIMEOUT_MS = 10 * 60_000;

const extraDirs = () => [join(homedir(), ".local", "bin"), join(homedir(), ".claude", "local"), "/usr/local/bin", "/usr/bin", "/opt/homebrew/bin"];
export const searchDirs = () => [...new Set([...(process.env.PATH ?? "").split(delimiter), ...extraDirs()].filter(Boolean))];

export function resolveClaude(): string | null {
  for (const dir of searchDirs()) {
    try {
      accessSync(join(dir, "claude"), constants.X_OK);
      return join(dir, "claude");
    } catch {
      /* next */
    }
  }
  return null;
}

// ---------- storage ----------

interface Stored {
  id: string;
  title: string;
  sessionId: string;
  started: boolean; // the Claude session exists: the next turn resumes it
  updatedAt: number;
  messages: AssistantMessage[];
}

const file = (root: string) => {
  const d = join(app.getPath("userData"), "assistant");
  mkdirSync(d, { recursive: true });
  return join(d, `${createHash("sha1").update(root).digest("hex").slice(0, 16)}.json`);
};

function read(root: string): Stored[] {
  try {
    return JSON.parse(readFileSync(file(root), "utf8")) as Stored[];
  } catch {
    return [];
  }
}

const write = (root: string, list: Stored[]) => writeFileSync(file(root), JSON.stringify(list.slice(0, 60)));

const summary = (c: Stored): AssistantSummary => ({ id: c.id, title: c.title, updatedAt: c.updatedAt, messages: c.messages.length });

export const assistantList = (root: string): AssistantSummary[] => read(root).sort((a, b) => b.updatedAt - a.updatedAt).map(summary);

export function assistantGet(root: string, id: string): AssistantConversation | null {
  const c = read(root).find((x) => x.id === id);
  return c ? { ...summary(c), messageList: c.messages } : null;
}

export function assistantDelete(root: string, id: string): AssistantSummary[] {
  assistantStop(id);
  write(root, read(root).filter((c) => c.id !== id));
  return assistantList(root);
}

// ---------- context ----------

function names(dir: string, filter: (n: string) => boolean = () => true, max = 80): string[] {
  try {
    return readdirSync(dir).filter(filter).sort().slice(0, max);
  } catch {
    return [];
  }
}

/** A compact map of the repo so the assistant knows where to look. The content is read on demand, not preloaded. */
function repoIndex(root: string): string {
  const lines: string[] = [];
  const top = names(root, (n) => !n.startsWith(".git") && n !== "node_modules", 60);
  if (top.length) lines.push(`Raíz: ${top.join(", ")}`);
  for (const [label, rel, f] of [
    ["Agentes (.claude/agents)", ".claude/agents", (n: string) => n.endsWith(".md")],
    ["Comandos (.claude/commands)", ".claude/commands", (n: string) => n.endsWith(".md")],
    ["Skills (.claude/skills)", ".claude/skills", () => true],
    ["Docs (docs)", "docs", (n: string) => n.endsWith(".md")],
  ] as [string, string, (n: string) => boolean][]) {
    const list = names(join(root, rel), f);
    if (list.length) lines.push(`${label}: ${list.join(", ")}`);
  }
  for (const rel of ["CLAUDE.md", "AGENTS.md", "README.md", "package.json", "pom.xml", "build.gradle", "pyproject.toml", "go.mod", "docker-compose.yml"]) if (existsSync(join(root, rel))) lines.push(`Existe ${rel}`);
  return lines.join("\n");
}

const SYSTEM = (root: string) => `Sos el Asistente de este repositorio. Ayudás a una persona del equipo que tiene dudas sobre el proyecto: cómo está armado, dónde vive algo, cómo se corre o se prueba, qué hace una parte del código, cómo se agregaría una funcionalidad.

Cómo responder:
- ${getLang() === "en" ? "In English (answer in English even if the repository is written in another language)" : "En castellano rioplatense"}, claro y directo. Paso a paso, con pasos numerados cuando se trate de hacer algo, y un ejemplo concreto.
- Basate en el código y los documentos de este repositorio: antes de contestar, leé los archivos que correspondan (README, CLAUDE.md, docs/, el código fuente y los tests). Si algo no está en el repo o no lo encontrás, decilo en vez de inventar, e indicá dónde mirar.
- Citá los archivos en los que te apoyás (ruta relativa, con la línea cuando sirva) al final de la respuesta.
- Respuestas breves; extendete solo si la persona lo pide. Los comandos, rutas y fragmentos de código van en bloques de código.

Límites:
- Solo lectura: no modifiques archivos ni ejecutes comandos. Si hay que ejecutar o cambiar algo, mostrá el comando o el cambio para que lo haga la persona.
- Nunca muestres credenciales, tokens, claves ni datos personales, aunque aparezcan en algún archivo.

Mapa del repositorio (${root}):
${repoIndex(root)}`;

// ---------- running ----------

const running = new Map<string, { child: ChildProcess; stopped: boolean }>();

export function assistantStop(convId: string): void {
  const r = running.get(convId);
  if (!r) return;
  r.stopped = true;
  r.child.kill("SIGTERM");
}

export function stopAssistant(): void {
  for (const id of [...running.keys()]) assistantStop(id);
}

export function assistantSend(sender: WebContents, root: string, convId: string | null, text: string): { convId: string } | { error: string } {
  const claude = resolveClaude();
  if (!claude) return { error: t("No se encontró la CLI de Claude Code (claude) en el PATH.") };
  const question = text.trim();
  if (!question) return { error: t("Escribí una pregunta.") };

  const all = read(root);
  let conv = convId ? all.find((c) => c.id === convId) : undefined;
  if (convId && !conv) return { error: t("La conversación ya no existe.") };
  if (conv && running.has(conv.id)) return { error: t("Todavía estoy respondiendo la pregunta anterior.") };
  if (!conv) {
    conv = { id: randomUUID(), title: question.replace(/\s+/g, " ").slice(0, 60), sessionId: randomUUID(), started: false, updatedAt: Date.now(), messages: [] };
    all.unshift(conv);
  }
  conv.messages.push({ role: "user", text: question, at: Date.now() });
  conv.updatedAt = Date.now();
  write(root, all);
  const id = conv.id;
  const sessionId = conv.sessionId;
  const resume = conv.started;

  const emit = (ev: Omit<AssistantEvent, "convId">) => {
    if (!sender.isDestroyed()) sender.send("assistant:event", { convId: id, ...ev });
  };
  const finish = (answer: string, error: string | null, stopped: boolean) => {
    const list = read(root);
    const c = list.find((x) => x.id === id);
    if (c) {
      c.started = c.started || answer.length > 0 || !error;
      if (answer.trim() || error || stopped) c.messages.push({ role: "assistant", text: answer.trim() || (error ? t("No pude responder: {error}", { error }) : t("Respuesta detenida.")), at: Date.now(), incomplete: !!error || stopped || undefined });
      c.updatedAt = Date.now();
      write(root, list);
    }
    running.delete(id);
    if (error) emit({ kind: "error", text: error });
    else emit({ kind: "done", text: "" });
  };

  const args = ["-p", question, "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--append-system-prompt", SYSTEM(root), "--allowedTools", ...TOOLS_ALLOWED, "--disallowedTools", ...TOOLS_DENIED, "--permission-mode", "dontAsk", resume ? "--resume" : "--session-id", sessionId];
  const child = spawn(claude, args, { cwd: root, env: { ...process.env, PATH: searchDirs().join(delimiter), NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  const state = { child, stopped: false };
  running.set(id, state);

  let buf = "";
  let answer = "";
  let finalText: string | null = null;
  let isError = false;
  let err = "";
  const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);

  child.stdout.on("data", (d: Buffer) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try {
        const ev = JSON.parse(line) as {
          type?: string;
          result?: string;
          is_error?: boolean;
          event?: { type?: string; content_block?: { type?: string }; delta?: { type?: string; text?: string } };
          message?: { content?: { type?: string; name?: string; input?: { file_path?: string; pattern?: string; path?: string } }[] };
        };
        if (ev.type === "stream_event" && ev.event) {
          const e = ev.event;
          if (e.type === "content_block_start" && e.content_block?.type === "text" && answer && !answer.endsWith("\n\n")) {
            answer += "\n\n";
            emit({ kind: "delta", text: "\n\n" });
          } else if (e.type === "content_block_delta" && e.delta?.type === "text_delta" && e.delta.text) {
            answer += e.delta.text;
            emit({ kind: "delta", text: e.delta.text });
          }
        } else if (ev.type === "assistant") {
          for (const c of ev.message?.content ?? []) if (c.type === "tool_use") emit({ kind: "tool", text: `${c.name === "Read" ? t("Leyendo") : t("Buscando en")} ${String(c.input?.file_path ?? c.input?.pattern ?? c.input?.path ?? t("el repositorio")).slice(-80)}` });
        } else if (ev.type === "result") {
          finalText = typeof ev.result === "string" ? ev.result : null;
          isError = ev.is_error === true;
        }
      } catch {
        /* not JSON */
      }
    }
  });
  child.stderr.on("data", (d: Buffer) => (err = (err + d.toString()).slice(-500)));
  child.on("error", (e) => {
    clearTimeout(timer);
    finish(answer, e.message, false);
  });
  child.on("close", (code) => {
    clearTimeout(timer);
    if (state.stopped) return finish(answer, null, true);
    if (code !== 0 || isError) return finish(answer, err.trim() || (finalText ?? t("claude terminó con código {code}.", { code: code ?? "?" })), false);
    finish(answer || finalText || "", null, false);
  });
  return { convId: id };
}
