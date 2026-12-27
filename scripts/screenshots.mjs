// Captures every section of the running application with synthetic data. Run: npm run screenshots
import { rmSync } from "node:fs";
import { demoRepo, launch, OUT, sandboxFolders, sleep } from "./lib/app.mjs";
import { recorder } from "./lib/gallery.mjs";

const THEMES = ["dark", "light"];
const LANGS = ["es", "en"];
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
const rec = recorder("demo-fixtures");
const dirs = sandboxFolders();
demoRepo(dirs.demo);
for (const t of [...THEMES, "themes"]) rmSync(`${OUT}/${t}`, { recursive: true, force: true });
const env = { MATEIDE_AUTONOMOUS: "1" };

const TEXT = {
  es: { newProject: "Nuevo proyecto", next: "Siguiente", cancel: "Cancelar", view: "Ver", perms: "Permisos" },
  en: { newProject: "New project", next: "Next", cancel: "Cancel", view: "View", perms: "Permissions" },
};

async function wizard(app, meta, shot) {
  const x = TEXT[meta.lang];
  if (!(await app.click(x.newProject, "nav"))) return rec.unavailable("New Project Wizard", "button not found");
  await app.settle();
  await shot("new-project-wizard", "New Project Wizard");
  await app.fill(".wiz-form input", "my-calculator");
  await app.fill(".wiz-form textarea", "A small calculator");
  await app.fill(".wiz-form input.wiz-grow", dirs.projects);
  await app.settle();
  await shot("new-project-information", "New Project Information");
  for (const [file, name] of [["boilerplate-selection", "Boilerplate Selection"], ["ai-configuration", "AI Configuration"], ["agent-selection", "Agent Selection"], ["project-summary", "Project Creation Summary"]]) {
    if (!(await app.click(x.next, ".dialog"))) return rec.unavailable(name, "the wizard did not advance");
    await app.settle();
    await shot(file, name);
  }
  await app.click(x.cancel, ".dialog");
  await app.settle();
}

/** Every entry of the side menu, whatever it contains, plus its tabs. */
async function sections(app, meta, shot, tabs) {
  const ids = await app.run(() => [...document.querySelectorAll("nav .menu button[data-section]")].map((b) => b.dataset.section));
  for (const id of ids) {
    await app.run((id) => document.querySelector(`nav button[data-section="${id}"]`).click(), id);
    await app.settle();
    await shot(`section-${slug(id)}`, id);
    if (!tabs) continue;
    const count = await app.run(() => [...document.querySelectorAll(".content .tabs button")].filter((b) => b.offsetParent).length);
    for (let i = 1; i < Math.min(count, 8); i++) {
      const name = await app.run((i) => {
        const b = [...document.querySelectorAll(".content .tabs button")].filter((x) => x.offsetParent)[i];
        if (!b) return null;
        const text = b.innerText.trim();
        if (/^(actualizar|refresh)$/i.test(text)) return null;
        b.click();
        return text;
      }, i);
      if (!name) continue;
      await app.settle();
      await shot(`section-${slug(id)}-tab-${i}`, `${id}: ${name}`);
    }
  }
  return ids;
}

async function extras(app, meta, shot) {
  const x = TEXT[meta.lang];
  const go = async (id) => {
    await app.run((id) => document.querySelector(`nav button[data-section="${id}"]`)?.click(), id);
    await app.settle();
  };
  await go("agents");
  if (await app.click(x.view, ".mate-agents")) {
    await app.settle();
    await shot("agent-detail", "Agent Detail");
    await app.escape();
    await app.settle();
  } else rec.unavailable("Agent Detail", "no agent to open");

  await go("agents");
  await app.run(() => document.querySelector(".mate-agents")?.scrollIntoView());
  await app.settle();
  await shot("agents-native-catalog", "Agents: MateIDE native catalog");

  await go("autonomous");
  await app.fill(".auto-field textarea", "Create a simple Python command-line calculator.");
  await app.settle();
  await shot("autonomous-configuration", "Autonomous Mode Configuration");
  if (await app.click(x.perms, ".auto-page")) {
    await app.settle();
    await shot("autonomous-permissions-empty", "Autonomous Mode Permissions (none yet)");
  }

  await app.run(() => [...document.querySelectorAll("nav .menu button")].find((b) => b.textContent.includes("Terminal"))?.click());
  await sleep(1500);
  await shot("terminal", "Terminal");
  // Close the shell itself: a hidden terminal would come back in every later set.
  await app.run(() => document.querySelector('button[aria-label="Terminar la terminal activa"], button[aria-label="Kill the active terminal"]')?.click());
  await sleep(500);
  await app.run(() => [...document.querySelectorAll("nav .menu button")].find((b) => b.textContent.includes("Terminal"))?.click());
  await app.settle();

  await app.run(() => document.querySelector(".nav-foot .theme-btn").click());
  await app.settle();
  await shot("theme-selector", "Theme Selector");
  await app.escape();
  await app.settle();
  await shot("language-selector", "Language Selector (toggle button in the side menu)");
}

/** One application launch per theme and language, so no state leaks between sets. */
async function pass(theme, lang, { folder, full = false, width = 1440, height = 900, only = null, dir = `${theme}/${lang}` }) {
  const app = await launch(dirs, { folder, env });
  try {
    await app.size(width, height);
    await app.preferences(theme, lang);
    const meta = { theme, lang, resolution: `${width}x${height}` };
    const suffix = width === 1440 ? "" : `-${width}x${height}`;
    const shot = async (file, section) => {
      if (only && !only.includes(file)) return;
      await rec.capture(app, { ...meta, section, file: `${dir}/${folder ? "" : "no-repo-"}${file}${suffix}.png` });
    };
    if (!folder) {
      await shot("welcome", "Welcome / No repository");
      if (theme === "dark" && lang === "es" && width === 1440) {
        const ids = await app.run(() => [...document.querySelectorAll("nav .menu button[data-section]")].map((b) => b.dataset.section));
        for (const id of ids) {
          await app.run((id) => document.querySelector(`nav button[data-section="${id}"]`).click(), id);
          await app.settle();
          await shot(`section-${slug(id)}`, `${id} (no repository)`);
        }
        await app.run(() => document.querySelector('nav button[data-section="files"]').click());
      }
      await wizard(app, meta, shot);
    } else {
      await sections(app, meta, shot, full);
      if (full) await extras(app, meta, shot);
    }
  } catch (e) {
    rec.unavailable(`pass ${theme}/${lang} ${folder ? "with" : "without"} repository`, e.message);
  } finally {
    await app.close();
  }
}

// Without a repository first: once one is opened the app remembers it.
for (const theme of THEMES) for (const lang of LANGS) await pass(theme, lang, {});
await pass("dark", "es", { width: 1920, height: 1080 });
for (const theme of THEMES) for (const lang of LANGS) await pass(theme, lang, { folder: dirs.demo, full: true });
await pass("dark", "es", { folder: dirs.demo, width: 1920, height: 1080 });
for (const theme of ["matrix", "system"]) await pass(theme, "es", { folder: dirs.demo, only: ["section-files", "section-agents", "section-mission", "section-autonomous"], dir: `themes/${theme}` });

rec.unavailable("Settings", "MateIDE has no settings screen: theme and language are buttons in the side menu");
rec.write();
