// Creates a new project folder. Used by the main process; nothing here runs project code, installs packages,
// commits, or grants any permission.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, realpathSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { sanitizeAIConfig, type AIConfig } from "../autonomous/providers/config.ts";
import { sha256 } from "../autonomous/workspace.ts";
import { agentMarkdown, catalogAgent, selectAgents } from "./catalog.ts";
import type { ProjectRecord } from "./registry.ts";
import { template } from "./templates.ts";

export interface NewProjectRequest {
  name: string;
  description: string;
  parent: string;
  template: string;
  git: boolean;
  branch: string;
  agents: string[];
  model: string | null;
  /** null or absent = create the project without AI. */
  ai?: AIConfig | null;
  numCtx: number;
  profile: "standard" | "extended";
  instructions: boolean;
  conventions: boolean;
  includeAgents: boolean;
}

export type Preview = { ok: true; destination: string; files: string[]; agents: string[] } | { ok: false; error: string };
export type Created = { ok: true; destination: string; record: ProjectRecord; files: string[] } | { ok: false; error: string };

const NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$/;
const BRANCH = /^(?!-)(?!.*\.\.)(?!.*\.lock$)[A-Za-z0-9._/-]{1,100}(?<![./])$/;
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

function insideRepository(dir: string): boolean {
  for (let current = dir; ; current = dirname(current)) {
    if (existsSync(join(current, ".git"))) return true;
    if (dirname(current) === current) return false;
  }
}

/** Every file of the project, rendered, keyed by relative path. */
function render(req: NewProjectRequest, id: string): Map<string, string> {
  const t = template(req.template)!;
  const description = req.description.trim() || "A new project.";
  const out = new Map<string, string>();
  for (const [path, content] of Object.entries(t.files)) out.set(path, content.replaceAll("{{name}}", req.name).replaceAll("{{description}}", () => description));
  const agents = req.includeAgents ? selectAgents(req.agents) : [];
  for (const agent of agents) out.set(`.mateide/agents/${agent}.md`, agentMarkdown(catalogAgent(agent)!));
  if (req.instructions) {
    const conventions = req.conventions
      ? ["", "## Conventions", "", "- Keep functions small and names explicit.", "- Keep logic apart from input and output.", "- Add a test for behaviour you change.", "- No third-party dependencies without saying why."]
      : [];
    out.set("AGENTS.md", ["# Project instructions", "", `${req.name}: ${description}`, "", `Template: ${t.name}.`, ...conventions, ""].join("\n"));
  }
  const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
  out.set(".mateide/project.json", json({ version: 1, id, name: req.name, template: t.id, agents: selectAgents(req.agents), ...(req.ai !== undefined && { ai: sanitizeAIConfig(req.ai) }) }));
  out.set(".mateide/workflow.json", json({ version: 1, steps: ["plan", "develop", "test", "review"], profile: req.profile }));
  return out;
}

export function previewProject(req: NewProjectRequest, forbidden: string[] = [], home = homedir()): Preview {
  const fail = (error: string): Preview => ({ ok: false, error });
  if (typeof req.name !== "string" || !NAME.test(req.name) || req.name.endsWith(".") || req.name.endsWith(" ") || RESERVED.test(req.name)) return fail("Invalid project name: use letters, numbers, spaces, dots, hyphens or underscores.");
  if (typeof req.description !== "string" || req.description.length > 500) return fail("The description is too long.");
  if (!template(req.template)) return fail("Unknown template.");
  if (req.git && !BRANCH.test(req.branch)) return fail("Invalid branch name.");
  if (typeof req.parent !== "string" || !isAbsolute(req.parent) || req.parent.includes("\0")) return fail("Choose the parent folder with its full path.");
  if (resolve(req.parent) !== req.parent.replace(new RegExp(`(?<=.)${sep}+$`), "")) return fail("The parent folder path cannot contain '.' or '..'.");
  let parent: string;
  try {
    parent = realpathSync(req.parent);
    if (!statSync(parent).isDirectory()) return fail("The parent is not a folder.");
    accessSync(parent, constants.W_OK | constants.X_OK);
  } catch {
    return fail("The parent folder does not exist or cannot be written.");
  }
  if (parent !== resolve(req.parent)) return fail("The parent folder goes through a symbolic link: choose the real path.");
  const destination = join(parent, req.name);
  try {
    lstatSync(destination);
    return fail("The destination already exists. MateIDE never overwrites a project.");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return fail("The destination cannot be checked.");
  }
  if (req.git && insideRepository(parent)) return fail("The parent folder is inside a Git repository. Turn Git off or choose another folder.");
  const canonical = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  const within = (dir: string, child: string) => child === dir || child.startsWith(dir.endsWith(sep) ? dir : dir + sep);
  const fromHome = relative(canonical(home), destination);
  if (!fromHome.startsWith("..") && fromHome.split(sep).some((s) => s.startsWith("."))) return fail("Projects cannot be created inside hidden configuration folders.");
  if (["/etc", "/usr", "/bin", "/lib", "/boot", "/proc", "/sys", "/dev", "/var"].some((p) => within(p, destination))) return fail("Projects cannot be created in system folders.");
  if (forbidden.map(canonical).some((f) => within(f, destination) || within(destination, f))) return fail("Projects cannot be created inside MateIDE's own folders.");
  const files = [...render(req, "preview").keys()].sort();
  return { ok: true, destination, files, agents: selectAgents(req.agents) };
}

export function createProject(req: NewProjectRequest, forbidden: string[] = [], home = homedir()): Created {
  const preview = previewProject(req, forbidden, home);
  if (!preview.ok) return preview;
  const { destination } = preview;
  const id = randomUUID();
  const files = render(req, id);
  /** Only what this call creates, in order, so a failure can be undone without touching anything else. */
  const created: { path: string; dir: boolean }[] = [];
  const makeDir = (dir: string) => {
    if (dir !== destination) makeDir(dirname(dir));
    try {
      mkdirSync(dir);
      created.push({ path: dir, dir: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || !created.some((c) => c.path === dir)) throw e;
    }
  };
  try {
    makeDir(destination);
    for (const [rel, content] of files) {
      const full = join(destination, rel);
      makeDir(dirname(full));
      writeFileSync(full, content, { flag: "wx" });
      created.push({ path: full, dir: false });
    }
    if (req.git) {
      try {
        // Arguments as a list, no shell; an empty template folder means no hooks are copied in.
        execFileSync("git", ["init", "--quiet", "--template=", `--initial-branch=${req.branch}`], { cwd: destination, stdio: "pipe", timeout: 15_000 });
      } catch {
        removeGitDir(join(destination, ".git"));
        throw new Error("git init failed");
      }
    }
  } catch (e) {
    for (const item of created.reverse()) {
      try {
        if (item.dir) rmdirSync(item.path);
        else unlinkSync(item.path);
      } catch {
        /* a folder that is not empty holds something we did not create */
      }
    }
    return { ok: false, error: `The project could not be created: ${e instanceof Error ? e.message : String(e)}` };
  }
  const record: ProjectRecord = {
    id,
    path: realpathSync(destination),
    template: req.template,
    agents: preview.agents,
    model: req.model,
    ...(req.ai !== undefined && { ai: sanitizeAIConfig(req.ai) }),
    numCtx: req.numCtx,
    profile: req.profile === "extended" ? "extended" : "standard",
    manifest: Object.fromEntries([...files].map(([path, content]) => [path, sha256(content)])),
    createdAt: new Date().toISOString(),
  };
  return { ok: true, destination: record.path, record, files: [...files.keys()].sort() };
}

/** A .git folder this call just started to create. */
function removeGitDir(dir: string): void {
  try {
    execFileSync("rm", ["-rf", "--", dir]);
  } catch {
    /* left for the person to inspect */
  }
}
