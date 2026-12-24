import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HealthIssue, HealthResult } from "../shared";
import { parseFrontmatter } from "./frontmatter";
import { sourceFor } from "./source";
import { repoStatus } from "./status";

// Read-only checks of the repo's Claude Code setup (agents, commands, skills, hooks, memory) and of the tools MateIDE
// relies on (git, gh, claude). Never writes and never fixes anything: it only says what it sees and where.

const run = (cmd: string, args: string[], cwd?: string): Promise<string | null> =>
  new Promise((resolve) => execFile(cmd, args, { cwd, timeout: 6000, encoding: "utf8" }, (e, out) => resolve(e ? null : String(out).trim())));

export async function checkHealth(root: string, ref: string | null = null): Promise<HealthResult> {
  const src = sourceFor(root, ref);
  const issues: HealthIssue[] = [];
  const add = (level: HealthIssue["level"], scope: string, message: string, path?: string) => issues.push({ level, scope, message, path });

  // ---- tools ----
  const [git, gh, ghAuth, claude] = await Promise.all([run("git", ["--version"]), run("gh", ["--version"]), run("gh", ["auth", "status"]), run("claude", ["--version"])]);
  add(git ? "ok" : "error", "Herramientas", git ? git.split("\n")[0] : "git no está instalado: MateIDE lo necesita.");
  add(claude ? "ok" : "warn", "Herramientas", claude ? `Claude Code ${claude.split("\n")[0]}` : "No encuentro la CLI `claude` en el PATH: sin ella no se pueden lanzar agentes ni usar el Asistente.");
  add(gh ? (ghAuth !== null ? "ok" : "warn") : "warn", "Herramientas", gh ? (ghAuth !== null ? "GitHub CLI con sesión iniciada." : "gh está instalado pero sin sesión: corré `gh auth login` para ver tus PRs.") : "GitHub CLI (gh) no está instalado: la sección GitHub no funciona.");

  // ---- repo ----
  if (ref === null) {
    try {
      const st = await repoStatus(root, null);
      if (st.behind > 0) add("warn", "Repositorio", `La rama ${st.branch} está ${st.behind} commit(s) atrás de ${st.upstream ?? "su remoto"}.`);
      if (st.changed > 0) add("warn", "Repositorio", `${st.changed} archivo(s) con cambios sin commitear.`);
      if (st.behind === 0 && st.changed === 0) add("ok", "Repositorio", `Rama ${st.branch} al día y sin cambios pendientes.`);
    } catch {
      add("warn", "Repositorio", "No pude leer el estado de git de esta carpeta.");
    }
  }
  add(src.exists("CLAUDE.md") ? "ok" : "warn", "Contexto", src.exists("CLAUDE.md") ? "Tiene CLAUDE.md." : "No hay CLAUDE.md: Claude no tiene instrucciones propias del proyecto. `/init` lo genera.", src.exists("CLAUDE.md") ? "CLAUDE.md" : undefined);

  // ---- agents ----
  const agentDir = ".claude/agents";
  const agents = src.listDir(agentDir).filter((f) => f.endsWith(".md"));
  if (agents.length === 0) add("warn", "Agentes", "El repo no define agentes en .claude/agents/ (la sección Agentes ofrece instalar los de MateIDE).");
  for (const f of agents) {
    const path = `${agentDir}/${f}`;
    const fm = parseFrontmatter(src.readFile(path) ?? "");
    if (!fm.name) add("error", "Agentes", `${f}: sin \`name\` en el frontmatter; Claude no lo reconoce.`, path);
    else if (fm.name !== f.replace(/\.md$/, "")) add("warn", "Agentes", `${f}: el nombre «${fm.name}» no coincide con el archivo.`, path);
    if (!fm.description) add("warn", "Agentes", `${f}: sin \`description\`; Claude no sabrá cuándo delegarle.`, path);
  }
  if (agents.length > 0 && !issues.some((i) => i.scope === "Agentes")) add("ok", "Agentes", `${agents.length} agente(s) bien definidos.`);

  // ---- commands & skills ----
  const cmds = src.listDir(".claude/commands").filter((f) => f.endsWith(".md"));
  for (const f of cmds) if (!parseFrontmatter(src.readFile(`.claude/commands/${f}`) ?? "").description) add("warn", "Comandos", `/${f.replace(/\.md$/, "")}: sin \`description\`.`, `.claude/commands/${f}`);
  const skills = src.listDir(".claude/skills").filter((n) => src.isDir(`.claude/skills/${n}`));
  for (const n of skills) {
    const p = `.claude/skills/${n}/SKILL.md`;
    if (!src.exists(p)) add("error", "Skills", `${n}: la carpeta no tiene SKILL.md.`, `.claude/skills/${n}`);
    else if (!parseFrontmatter(src.readFile(p) ?? "").description) add("warn", "Skills", `${n}: sin \`description\`; Claude no sabrá cuándo cargarla.`, p);
  }
  if (cmds.length + skills.length > 0 && !issues.some((i) => i.scope === "Comandos" || i.scope === "Skills")) add("ok", "Comandos y skills", `${cmds.length} comando(s) y ${skills.length} skill(s) con descripción.`);

  // ---- hooks ----
  const hookFiles = src.listDir(".claude/hooks").filter((f) => !src.isDir(`.claude/hooks/${f}`));
  let settings = "";
  try {
    settings = src.readFile(".claude/settings.json") ?? "";
    if (settings) JSON.parse(settings);
  } catch {
    add("error", "Hooks", ".claude/settings.json no es un JSON válido: Claude lo ignora.", ".claude/settings.json");
    settings = "";
  }
  for (const f of hookFiles) if (!settings.includes(f)) add("warn", "Hooks", `${f} existe pero no figura en .claude/settings.json: no se ejecuta solo.`, `.claude/hooks/${f}`);
  for (const m of settings.matchAll(/\.claude\/hooks\/([\w.-]+)/g)) if (!src.exists(`.claude/hooks/${m[1]}`)) add("error", "Hooks", `settings.json referencia .claude/hooks/${m[1]}, que no existe.`, ".claude/settings.json");
  if (hookFiles.length > 0 && !issues.some((i) => i.scope === "Hooks")) add("ok", "Hooks", `${hookFiles.length} hook(s) cableados.`);

  // ---- memory ----
  const mem = join(homedir(), ".claude", "projects", root.replace(/[^a-zA-Z0-9]/g, "-"), "memory");
  add(existsSync(mem) ? "ok" : "warn", "Memoria", existsSync(mem) ? "Claude Code tiene memoria guardada para este proyecto." : "Todavía no hay memoria de Claude Code para este proyecto (se crea cuando Claude guarda algo).");

  const order = { error: 0, warn: 1, ok: 2 } as const;
  issues.sort((a, b) => order[a.level] - order[b.level] || a.scope.localeCompare(b.scope));
  return { ok: true, issues, checkedAt: Date.now() };
}
