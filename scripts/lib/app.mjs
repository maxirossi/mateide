// Drives the built MateIDE through Electron's DevTools protocol: no extra dependencies. Everything runs in a
// temporary HOME and data folder, so no personal repository, history or account can show up.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const OUT = join(ROOT, "artifacts", "screenshots");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function sandboxFolders() {
  const base = mkdtempSync(join(tmpdir(), "mateide-shots-"));
  const dirs = { base, home: join(base, "home"), userData: join(base, "userdata"), projects: join(base, "projects"), demo: join(base, "projects", "demo-repo") };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  return dirs;
}

/** A small synthetic repository. */
export function demoRepo(dir) {
  const put = (rel, text) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  };
  put("README.md", "# Demo shop\n\nSynthetic repository used for screenshots.\n");
  put("package.json", JSON.stringify({ name: "demo-shop", version: "0.1.0", scripts: { start: "node src/server.js", test: "node --test" } }, null, 2));
  put("src/server.js", 'const http = require("node:http");\nconst { total } = require("./cart");\n\nhttp.createServer((_req, res) => res.end(String(total([])))).listen(3000);\n');
  put("src/cart.js", "const total = (items) => items.reduce((sum, i) => sum + i.price * i.qty, 0);\nmodule.exports = { total };\n");
  put("db/schema.sql", "CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT NOT NULL, price INTEGER NOT NULL);\nCREATE TABLE orders (id INTEGER PRIMARY KEY, product_id INTEGER REFERENCES products(id), qty INTEGER);\n");
  put(".claude/agents/demo-reviewer.md", "---\nname: demo-reviewer\ndescription: Demonstration agent that reviews cart logic.\n---\n\n# demo-reviewer\n");
  const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "pipe", env: { PATH: process.env.PATH, HOME: dir, GIT_AUTHOR_NAME: "Demo", GIT_AUTHOR_EMAIL: "demo@example.com", GIT_COMMITTER_NAME: "Demo", GIT_COMMITTER_EMAIL: "demo@example.com" } });
  git("init", "--quiet", "--initial-branch=main");
  git("add", ".");
  git("commit", "--quiet", "-m", "Demo data");
  put("src/cart.js", "const total = (items) => items.reduce((sum, i) => sum + i.price * i.qty, 0);\nconst count = (items) => items.length;\nmodule.exports = { total, count };\n");
}

function environment(dirs, extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(CLAUDE|ANTHROPIC|GH_|GITHUB_|OPENAI|AWS_|SSH_|DBUS_SESSION)/.test(k)) env[k] = v;
  return { ...env, HOME: dirs.home, XDG_CONFIG_HOME: join(dirs.home, ".config"), XDG_DATA_HOME: join(dirs.home, ".local"), GH_CONFIG_DIR: join(dirs.home, ".config", "gh"), MATEIDE_USER_DATA: dirs.userData, SHELL: "/bin/sh", PS1: "demo$ ", USER: "demo", LOGNAME: "demo", ...extra };
}

export async function launch(dirs, { folder, env = {} } = {}) {
  if (!existsSync(join(ROOT, "out", "main", "index.js"))) throw new Error("Run `npm run build` first.");
  const electron = createRequire(import.meta.url)("electron");
  const port = 9400 + Math.floor(Math.random() * 400);
  const child = spawn(electron, [ROOT, "--no-sandbox", `--remote-debugging-port=${port}`, "--force-device-scale-factor=1", ...(folder ? [folder] : [])], { cwd: dirs.base, env: environment(dirs, env), stdio: "ignore" });
  let target;
  for (let i = 0; i < 100 && !target; i++) {
    await sleep(200);
    try {
      target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page");
    } catch {
      /* not listening yet */
    }
  }
  if (!target) {
    child.kill();
    throw new Error("The application did not start.");
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  const waiting = new Map();
  let id = 0;
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    waiting.get(d.id)?.(d);
    waiting.delete(d.id);
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const mine = ++id;
      const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 30_000);
      waiting.set(mine, (d) => {
        clearTimeout(timer);
        d.error ? reject(new Error(d.error.message)) : resolve(d.result);
      });
      ws.send(JSON.stringify({ id: mine, method, params }));
    });

  const app = {
    size: (width, height) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }),
    async run(fn, ...args) {
      const r = await send("Runtime.evaluate", { expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "page error");
      return r.result.value;
    },
    /** Wait until the visible text stops changing. */
    async settle(max = 6000) {
      let last = "";
      for (let t = 0; t < max; t += 300) {
        await sleep(300);
        const now = await app.run(() => document.body.innerText);
        if (now === last) break;
        last = now;
      }
      await app.run(() => document.fonts.ready.then(() => true));
    },
    async waitFor(fn, timeout = 15_000, ...args) {
      for (let t = 0; t < timeout; t += 250) {
        if (await app.run(fn, ...args)) return true;
        await sleep(250);
      }
      return false;
    },
    /** Clicks the first visible button whose text is (or starts with) `text`. */
    click: (text, scope = "body") =>
      app.run((text, scope) => {
        const all = [...document.querySelectorAll(`${scope} button`)].filter((b) => b.offsetParent !== null && !b.disabled);
        const found = all.find((b) => b.innerText.trim() === text) ?? all.find((b) => b.innerText.trim().startsWith(text));
        found?.click();
        return !!found;
      }, text, scope),
    fill: (selector, value) =>
      app.run((selector, value) => {
        const el = document.querySelector(selector);
        if (!el) return false;
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, value);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      }, selector, value),
    escape: () => app.run(() => (window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), document.body.click(), true)),
    async preferences(theme, lang) {
      // Nothing left over from an earlier set (open terminals, tabs) may show up in this one.
      await app.run((theme) => (localStorage.clear(), localStorage.setItem("mateide.theme", theme)), theme);
      await app.run((lang) => window.mate.setLang(lang), lang);
      await send("Page.reload");
      await sleep(800);
      await app.waitFor(() => !!document.querySelector("nav .menu button"));
      await app.settle();
    },
    /** Layout problems that can be measured, for the visual audit. */
    inspect: () =>
      app.run(() => {
        const issues = [];
        if (document.documentElement.scrollWidth > window.innerWidth + 1) issues.push("horizontal page scroll");
        for (const el of document.querySelectorAll("button, h1, h2, .badge, th")) {
          if (el.offsetParent === null || el.closest(".xterm")) continue;
          if (el.scrollWidth > el.clientWidth + 2 && el.clientWidth > 0 && getComputedStyle(el).textOverflow !== "ellipsis") issues.push(`clipped: ${el.innerText.trim().slice(0, 40)}`);
        }
        return [...new Set(issues)].slice(0, 8);
      }),
    async png() {
      const personal = [userInfo().username, ROOT].filter((s) => s.length > 2);
      const text = await app.run(() => document.body.innerText + [...document.querySelectorAll("input")].map((i) => i.value).join(" "));
      const leak = personal.find((p) => text.includes(p));
      if (leak) throw new Error("the screen shows a personal name or path");
      return Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64");
    },
    async close() {
      ws.close();
      child.kill();
      await sleep(600);
    },
  };
  await app.size(1440, 900);
  await app.waitFor(() => !!document.querySelector("nav .menu button"));
  await app.settle();
  return app;
}

export const readJson = (file, fallback) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : fallback);
