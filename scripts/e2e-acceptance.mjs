// Acceptance test on the running application with a REAL local model: create a project with the wizard, then let
// Autonomous Mode build a calculator in it. Permissions are approved by this script, standing in for the person.
// Run: npm run screenshots:autonomous [-- <model>]
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LinuxSandbox } from "../src/autonomous/sandbox.ts";
import { launch, OUT, sandboxFolders, sleep } from "./lib/app.mjs";
import { recorder } from "./lib/gallery.mjs";

const MODEL = process.argv[2] ?? "llama3:latest";
const PROMPT = `Create a simple Python command-line calculator using only the Python standard library.

Implement addition, subtraction, multiplication and division.

Handle division by zero gracefully.

Create a calculator.py file with reusable arithmetic functions and a command-line entry point.

Include a README explaining how to run it.`;

const rec = recorder("real-ollama-run");
rmSync(join(OUT, "autonomous-real-runs"), { recursive: true, force: true });
const dirs = sandboxFolders();
const project = join(dirs.projects, "my-calculator");
const checks = [];
const check = (name, ok, detail = "") => {
  checks.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
  return !!ok;
};

const app = await launch(dirs, {});
let n = 0;
const shot = (file, section) => rec.capture(app, { section, theme: "dark", lang: "es", resolution: "1440x900", file: `autonomous-real-runs/${String(++n).padStart(2, "0")}-${file}.png` });
const pick = async (label, option) => {
  await app.run((label) => document.querySelector(`[aria-label="${label}"]`)?.click(), label);
  await sleep(400);
  return app.run((option) => {
    const found = [...document.querySelectorAll('[role="option"]')].find((o) => o.innerText.trim().startsWith(option));
    found?.click();
    return !!found;
  }, option);
};
let detail = null;
try {
  await app.preferences("dark", "es");
  await shot("no-repository", "Launch without a repository");
  check("new project button", await app.click("Nuevo proyecto", "nav"));
  await app.settle();
  await app.fill(".wiz-form input", "my-calculator");
  await app.fill(".wiz-form input.wiz-grow", dirs.projects);
  await app.settle();
  await shot("information", "New Project Information");
  await app.click("Siguiente", ".dialog");
  await app.settle();
  check("Python CLI template selected", await app.run(() => document.querySelector(".wiz-card.active")?.innerText.startsWith("Python CLI")));
  await app.click("Siguiente", ".dialog");
  await app.settle();
  check("model chosen", await pick("Modelo", MODEL), MODEL);
  await shot("ai", "AI Configuration");
  await app.click("Siguiente", ".dialog");
  await app.settle();
  await shot("agents", "Agent Selection (Minimal)");
  await app.click("Siguiente", ".dialog");
  await app.settle();
  await shot("summary", "Project Creation Summary");
  await app.click("Crear proyecto", ".dialog");
  await app.waitFor(() => !document.querySelector(".dialog"));
  await app.settle();

  check("expected files", ["README.md", "AGENTS.md", ".gitignore", ".editorconfig", "src/main.py", "tests/__init__.py", ".mateide/project.json"].every((f) => existsSync(join(project, f))));
  check("Git repository on main", existsSync(join(project, ".git")) && execFileSync("git", ["symbolic-ref", "--short", "HEAD"], { cwd: project }).toString().trim() === "main");
  check("five agent definitions", readdirSync(join(project, ".mateide/agents")).length === 5);
  check("project opened", await app.run((p) => document.body.innerText.includes(p), project));
  check("file explorer updated", await app.waitFor(() => /README\.md/.test(document.querySelector(".content")?.innerText ?? "")));
  await shot("project-open", "Created project in the file explorer");

  check("Autonomous Mode available", await app.run(() => (document.querySelector('nav button[data-section="autonomous"]')?.click(), !!document.querySelector('nav button[data-section="autonomous"]'))));
  await app.settle();
  check("Autonomous Mode recognizes the project", await app.waitFor((p) => document.querySelector(".auto-page")?.innerText.includes(p), 10_000, project));
  await app.fill(".auto-field textarea", PROMPT);
  await app.settle();
  await shot("configuration", "Autonomous Mode Configuration");
  check("workflow started", await app.click("Iniciar", ".auto-page"));

  const taken = new Set();
  const once = async (key, section) => {
    if (taken.has(key)) return;
    taken.add(key);
    await shot(key, section);
  };
  const deadline = Date.now() + 32 * 60_000;
  let approvals = 0;
  while (Date.now() < deadline) {
    await sleep(1500);
    detail = await app.run(async () => {
      const [run] = await window.mate.aiRuns();
      return run ? window.mate.aiDetail(run.id) : null;
    });
    if (!detail) continue;
    if (detail.pending) {
      await app.waitFor(() => !!document.querySelector('[role="alertdialog"]'), 5000);
      await once("permission-request", "Autonomous Mode Permissions");
      if (await app.click("Permitir en esta ejecución", '[role="alertdialog"]')) approvals++;
      continue;
    }
    const types = new Set(detail.events.map((e) => e.type));
    if (types.has("agent.started")) await once("running", "Autonomous Mode Running");
    if (types.has("task.assigned")) await once("tasks", "Autonomous Mode Task Timeline");
    if (types.has("qa.passed") || types.has("qa.failed")) await once("qa", "Autonomous Mode QA");
    if (["completed", "failed", "blocked", "cancelled"].includes(detail.run.status)) break;
  }
  await app.settle();
  await app.run(() => document.querySelector(".auto-page .usage-cards")?.scrollIntoView());
  await shot("results", "Autonomous Mode Results");
  await app.run(() => document.querySelector(".auto-timeline")?.scrollIntoView());
  await shot("timeline", "Autonomous Mode Timeline");

  const run = detail?.run;
  check("run completed", run?.status === "completed", `${run?.status} ${run?.stopReason ?? run?.summary?.reason ?? ""} ${run?.summary?.detail ?? ""}`);
  check("permissions approved through the dialog", approvals > 0, `${approvals} approvals`);
  const permissions = await app.run(() => window.mate.aiPermissions());
  check("permissions persisted", permissions.length > 0, `${permissions.length} records`);
  const agents = [...new Set(detail?.events.map((e) => e.agentId).filter(Boolean))];
  check("agents coordinated", ["mate-planner", "mate-developer", "mate-qa"].every((a) => agents.includes(a)), agents.join(", "));
  check("QA executed tests", (run?.summary?.testsRun ?? 0) > 0, `${run?.summary?.testsPassed ?? 0}/${run?.summary?.testsRun ?? 0}`);
  check("generated artifacts", existsSync(join(project, "calculator.py")) && existsSync(join(project, "README.md")), run?.summary?.files.join(", ") ?? "");
  if (existsSync(join(project, "calculator.py"))) {
    // Generated code is untrusted: check it inside the sandbox, not here.
    const probe = `import calculator as c\nf=lambda *n: next(getattr(c,x) for x in n if hasattr(c,x))\nassert f("add")(2,3)==5 and f("subtract","sub")(10,4)==6 and f("multiply","mul")(6,7)==42 and f("divide","div")(20,4)==5\nprint("ok")`;
    const r = await new LinuxSandbox().python({ cwd: project, readOnly: [project], args: ["-B", "-c", `import sys\nsys.path.append('.')\n${probe}`], timeoutMs: 30_000 });
    check("independent arithmetic check", r.stdout.trim() === "ok", r.stderr.trim().split("\n").pop() ?? "");
  }
  console.log(JSON.stringify({ model: MODEL, status: run?.status, usage: detail?.usage.total, durationMs: run?.summary?.durationMs }));
} catch (e) {
  check("acceptance flow", false, e.message);
} finally {
  await app.close();
}
mkdirSync(join(OUT, "autonomous-real-runs"), { recursive: true });
writeFileSync(join(OUT, "autonomous-real-runs", "checks.json"), JSON.stringify({ model: MODEL, checks, status: detail?.run.status ?? null, usage: detail?.usage.total ?? null, summary: detail?.run.summary ?? null }, null, 2));
if (existsSync(join(project, "calculator.py"))) console.log(readFileSync(join(project, "calculator.py"), "utf8"));
rec.write();
process.exit(checks.every((c) => c.ok) ? 0 : 1);
