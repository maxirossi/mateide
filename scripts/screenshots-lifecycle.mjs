// Milestone 0.6 in the real application: the run summary of the sanitized first real run, its agent states and the Flujos
// numbers. Temporary HOME and data; no Claude, no inference. Run after `npm run build`.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { launch, OUT, ROOT, sandboxFolders } from "./lib/app.mjs";

const out = join(OUT, "lifecycle");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const dirs = sandboxFolders();
const project = join(dirs.projects, "mate-notes");
mkdirSync(join(project, ".mateide", "native"), { recursive: true });
writeFileSync(join(project, ".mateide", "native", "plan.md"), "AC1 AC2 AC3 AC4 AC5 AC6 AC7 AC8\n- [x] data\n- [x] backend\n- [x] ui\n- [x] readme\n- [x] review\n");
writeFileSync(join(project, "README.md"), "# mate-notes (fixture)\n");
cpSync(join(ROOT, "scripts", "fixtures", "lifecycle-run"), join(dirs.home, ".claude", "projects", realpathSync(project).replace(/[^a-zA-Z0-9]/g, "-")), { recursive: true });

let app;
const shot = async (name) => {
  await app.settle();
  writeFileSync(join(out, `${name}.png`), await app.png());
  console.log(`captured ${name}`);
};
const see = (text) => app.waitFor((text) => document.body.innerText.includes(text), 20_000, text);
try {
  app = await launch(dirs, { folder: project, env: { MATEIDE_AUTONOMOUS: "1" } });
  await app.size(1400, 1100);
  await app.waitFor(() => !!document.querySelector("nav .menu button"));
  assert.ok(await app.click("Autonomous Mode", "nav"));
  assert.ok(await see("FINISHED — VALIDATION INCOMPLETE"), "summary");
  await app.run(() => [...document.querySelectorAll("b")].find((b) => b.innerText === "Resumen de ejecuciones")?.scrollIntoView());
  await shot("01-run-summary");
  const list = await app.run((root) => window.mate.lifecycleList(root), realpathSync(project));
  assert.equal(list[0].delegations, 8);
  assert.equal(list[0].agents.filter((a) => a.status === "RUNNING").length, 0);
  assert.ok(await app.click("Generate Execution Audit"), "audit button");
  assert.ok(await see("Ver auditoría"), "audit generated");
  await app.run(() => [...document.querySelectorAll("button")].find((b) => b.innerText === "Ver auditoría")?.scrollIntoView({ block: "center" }));
  await shot("03-audit-actions");
  assert.equal(await app.run((root, id) => window.mate.auditGenerate(root, id), "/etc", list[0].sessionId).then((r) => r.ok), false, "only known projects can be audited");
  assert.ok(await app.click("Ver línea de tiempo y grafo"), "graph button");
  assert.ok(await app.waitFor(() => /tiempo acumulado de subagentes/i.test(document.body.innerText)), "Flujos");
  await shot("02-flows");
} finally {
  app?.close();
}
