// Milestone 0.5 screens, and a walk through the wizard and the AI settings in the real application (temporary HOME and
// data). The first pass uses the installed `claude` for detection only. The second uses the FAKE CLI to reach a
// permission dialog: its captures are named "simulated". No inference in either. Run after `npm run build`.
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { findClaude } from "../src/autonomous/providers/claude-cli.ts";
import { ClaudeBillingPolicy } from "../src/billing/claudeBillingPolicy.ts";
import { launch, OUT, ROOT, sandboxFolders, sleep } from "./lib/app.mjs";

const out = join(OUT, "multi-provider");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const dirs = sandboxFolders();
const shim = (name, target) => {
  const dir = join(dirs.base, name);
  mkdirSync(dir);
  symlinkSync(target, join(dir, "claude"));
  symlinkSync(process.execPath, join(dir, "node")); // the fake CLI is a Node script
  // Only system folders besides the shim, so no personal path reaches the screen.
  return [dir, "/usr/local/bin", "/usr/bin", "/bin"].join(":");
};
let app;
const shot = async (name) => {
  await app.settle();
  writeFileSync(join(out, `${name}.png`), await app.png());
  console.log(`captured ${name}`);
};
const text = () => app.run(() => document.body.innerText);
const tap = (selector) => app.run((s) => (document.querySelector(s)?.click(), !!document.querySelector(s)), selector);
const press = async (label, scope) => assert.ok(await app.click(label, scope), `button ${label}`);
const scroll = (selector) => app.run((s) => document.querySelector(s)?.scrollIntoView({ block: "start" }), selector);
const ready = () => app.waitFor(() => !document.body.innerText.includes("Detectando…"), 30_000);

const project = join(dirs.projects, "mate-notes-demo");
const ANSWERS = {
  "Mate Planner": { projectName: "demo", summary: "s", tasks: [{ id: "task-001", title: "Add", description: "add two numbers", dependsOn: [], acceptanceCriteria: ["add returns the sum"], expectedFiles: ["src/main.py"] }] },
  "Mate QA": { c1: { call: "add(2, 3)", expected: "5", raises: "" } },
  "Mate Reviewer": { approved: true, requirements: [], correctiveTasks: [] },
};
try {
  const real = findClaude();
  app = await launch(dirs, { env: { MATEIDE_AUTONOMOUS: "1", ...(real && { PATH: shim("real", realpathSync(real)) }) } });
  await press("Nuevo proyecto", "nav");
  await app.fill(".wiz-form input", "mate-notes-demo");
  await app.fill(".wiz-form input.wiz-grow", dirs.projects);
  await app.settle();
  await press("Siguiente", ".dialog");
  await app.settle();
  await press("Siguiente", ".dialog");
  await ready();
  await shot("01-wizard-ai-provider");
  assert.ok(await tap('[data-provider="claude-code"] .provider-pick'), "Claude card");
  await press("Configurar", '[data-provider="claude-code"]');
  await shot("02-claude-configuration");
  await tap('[data-provider="ollama"] .provider-pick');
  await press("Configurar", '[data-provider="ollama"]');
  await shot("03-ollama-configuration");
  await press("Siguiente", ".dialog");
  await shot("04-agent-selection");
  await press("Siguiente", ".dialog");
  await app.settle();
  await press("Crear proyecto", ".dialog");
  assert.ok(await app.waitFor(() => !document.querySelector(".dialog"), 20_000), "the project was created");
  await tap('nav button[data-section="autonomous"]');
  await ready();
  await shot("05-autonomous-ollama");
  await press("IA del proyecto");
  await ready();
  await shot("06-project-settings");
  assert.ok(await tap('.dialog [data-provider="claude-code"] .provider-pick'), "change provider");
  await press("Guardar", ".dialog");
  assert.ok(await app.waitFor(() => !document.querySelector(".dialog") && document.body.innerText.includes("no está autorizada"), 15_000), "the saved provider is used, unauthorized");
  const saved = JSON.parse(readFileSync(join(project, ".mateide", "project.json"), "utf8"));
  assert.equal(saved.ai.defaultProvider, "claude-code", "settings persisted");
  await shot("07-autonomous-claude-not-authorized");
  await app.close();

  // Simulated pass: the authorization the native dialog would record is written directly.
  mkdirSync(join(dirs.userData, "autonomous"), { recursive: true });
  writeFileSync(join(dirs.userData, "autonomous", "consent.json"), JSON.stringify([`claude-code\n${realpathSync(project)}`]));
  // And the billing confirmation the person would give in the other native dialog, for the fake account.
  const fake = new ClaudeBillingPolicy({ home: dirs.base });
  const { fingerprint } = await fake.inspect({ executable: join(ROOT, "scripts", "fixtures", "fake-claude.mjs"), env: { PATH: process.env.PATH }, cwd: project });
  mkdirSync(join(dirs.userData, "billing"), { recursive: true });
  writeFileSync(join(dirs.userData, "billing", "claude.json"), JSON.stringify({ fingerprint, confirmedAt: new Date().toISOString() }));
  app = await launch(dirs, { folder: project, env: { MATEIDE_AUTONOMOUS: "1", PATH: shim("fake", join(ROOT, "scripts", "fixtures", "fake-claude.mjs")), FAKE_CLAUDE_ANSWERS: JSON.stringify(ANSWERS), FAKE_CLAUDE_FILES: JSON.stringify({ "src/main.py": "def add(a, b):\n    return a + b\n" }) } });
  await tap('nav button[data-section="autonomous"]');
  await ready();
  assert.ok(await app.waitFor(() => document.body.innerText.includes("desactivados, confirmado por vos"), 30_000), "billing panel");
  assert.ok((await text()).includes("Max 5x"), "plan shown");
  assert.ok(!(await text()).includes("USD por llamada"), "no USD budget");
  await shot("08-simulated-native-terminal-billing");
  await press("Instalar agentes y skills en el proyecto");
  assert.ok(await app.waitFor(() => document.body.innerText.includes("Instalado:"), 15_000), "native install");
  await shot("09-simulated-native-installed");
  await app.fill(".auto-field textarea", "add numbers");
  await app.settle();
  await press("Iniciar");
  assert.ok(await app.waitFor(() => !!document.querySelector('[role="alertdialog"]'), 30_000), `permission dialog; screen: ${(await text()).slice(0, 600)}`);
  await shot("10-simulated-permission-dialog");
  await press("Permitir en esta ejecución", '[role="alertdialog"]');
  await sleep(2000);
  await scroll(".usage-cards");
  await shot("11-simulated-autonomous-run");
  console.log(`\nwizard and settings validated; captures in artifacts/screenshots/multi-provider`);
} finally {
  await app?.close();
}
process.exit(0);
