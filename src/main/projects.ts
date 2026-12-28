// IPC for creating projects and for the MateIDE agent catalog of a project.
import { app, BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from "electron";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { OllamaProvider } from "../autonomous/ollama.ts";
import { safePath } from "../autonomous/workspace.ts";
import { agentMarkdown, catalogAgent, selectAgents } from "../project/catalog.ts";
import { createProject, previewProject, type NewProjectRequest } from "../project/initializer.ts";
import { ProjectRegistry, type ProjectRecord } from "../project/registry.ts";
import { fromApp } from "./autonomous";
import { sanitizeAIConfig } from "../autonomous/providers/config.ts";

export interface ProjectHost {
  enableAutonomous(): void;
}

export const projectRegistry = () => new ProjectRegistry(join(app.getPath("userData"), "projects.json"));
const forbidden = () => [app.getPath("userData"), app.getAppPath(), process.resourcesPath];

function request(raw: unknown): NewProjectRequest {
  const r = (raw ?? {}) as Record<string, unknown>;
  const s = (v: unknown, max: number) => (typeof v === "string" && v.length <= max ? v : "");
  return {
    name: s(r.name, 80),
    description: s(r.description, 500),
    parent: s(r.parent, 4096),
    template: s(r.template, 40),
    git: r.git !== false,
    branch: s(r.branch, 100),
    agents: Array.isArray(r.agents) ? r.agents.filter((a): a is string => typeof a === "string").slice(0, 30) : [],
    model: s(r.model, 120) || null,
    ...(r.ai !== undefined && { ai: sanitizeAIConfig(r.ai) }),
    numCtx: [4096, 8192, 16384].includes(Number(r.numCtx)) ? Number(r.numCtx) : 4096,
    profile: r.profile === "extended" ? "extended" : "standard",
    instructions: r.instructions !== false,
    conventions: r.conventions !== false,
    includeAgents: r.includeAgents !== false,
  };
}

/** The record of a folder MateIDE created, looked up by its real path. */
function recordOf(root: unknown): ProjectRecord | null {
  if (typeof root !== "string") return null;
  try {
    return projectRegistry().get(realpathSync(root));
  } catch {
    return null;
  }
}

export function registerProjects(host: ProjectHost): void {
  const handle = (channel: string, fn: (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown) =>
    ipcMain.handle(channel, (e, ...args) => {
      if (!fromApp(e)) throw new Error("Refused.");
      return fn(e, ...args);
    });

  handle("project:pick-parent", async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const options: Electron.OpenDialogOptions = { properties: ["openDirectory", "createDirectory"] };
    const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    return picked.canceled ? null : (picked.filePaths[0] ?? null);
  });
  handle("project:models", async () => {
    try {
      return (await new OllamaProvider().listModels()).filter((m) => !m.remote).map((m) => m.name);
    } catch {
      return [];
    }
  });
  handle("project:preview", (_e, raw) => previewProject(request(raw), forbidden()));
  handle("project:create", (_e, raw, enableAutonomous) => {
    const res = createProject(request(raw), forbidden());
    if (!res.ok) return res;
    projectRegistry().save(res.record);
    if (enableAutonomous === true) host.enableAutonomous();
    return { ok: true, destination: res.destination, files: res.files };
  });
  handle("project:info", (_e, root) => {
    const r = recordOf(root);
    return r ? { template: r.template, agents: r.agents, model: r.model, numCtx: r.numCtx } : null;
  });
  handle("project:set-agents", (_e, root, ids) => {
    const r = recordOf(root);
    if (!r || !Array.isArray(ids)) return false;
    projectRegistry().save({ ...r, agents: selectAgents(ids.filter((i): i is string => typeof i === "string")) });
    return true;
  });
  /** Copies a built-in definition into the open folder, as a MateIDE or a Claude Code agent. Never overwrites. */
  handle("project:copy-agent", (_e, root, id, target) => {
    const agent = catalogAgent(String(id));
    if (!agent || typeof root !== "string") return { ok: false, error: "Unknown agent." };
    const rel = `${target === "claude" ? ".claude" : ".mateide"}/agents/${agent.id}.md`;
    try {
      const real = realpathSync(root);
      // safePath refuses hidden entries on purpose; the two fixed folders are checked as plain names.
      const full = join(real, rel);
      safePath(real, rel.slice(1));
      if (existsSync(full)) return { ok: false, error: "That file already exists." };
      mkdirSync(dirname(full), { recursive: true });
      if (realpathSync(dirname(full)) !== dirname(full)) return { ok: false, error: "The agents folder is a link." };
      writeFileSync(full, agentMarkdown(agent), { flag: "wx" });
      return { ok: true, path: rel };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });
}
