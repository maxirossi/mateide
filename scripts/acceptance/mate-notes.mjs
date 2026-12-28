// Independent acceptance of MateNotes, fixed before anything is generated. It only uses the public contract of the
// request, over HTTP, on a throwaway copy inside the sandbox. It does not click the page: the two page checks are static.
//   node scripts/acceptance/mate-notes.mjs <project> <out.json>
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startWebApp } from "../../src/autonomous/webhost.ts";

/** `edit` adds the checks of the milestone 0.5 prompt, which also asks to change a note. */
export async function acceptNotes(project, { edit = false } = {}) {
  const checks = {};
  const copy = mkdtempSync(join(tmpdir(), "mate-notes-"));
  const sources = (dir) => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? sources(join(dir, f)) : [join(dir, f)]));
  let app = null;
  const start = async () => (app = await startWebApp(copy, join(copy, "app.py"), { timeoutMs: 60_000 }));
  const call = async (method, path, body) => {
    const r = await app.request(method, path, body === undefined ? "" : JSON.stringify(body), body === undefined ? {} : { "Content-Type": "application/json" });
    let json = null;
    try {
      json = JSON.parse(r.body.toString());
    } catch {
      /* not JSON */
    }
    return { status: r.status, json, text: r.body.toString() };
  };
  const notes = async () => (await call("GET", "/api/notes")).json;
  const has = async (text) => ((await notes()) ?? []).some((n) => n?.text === text);
  const check = async (name, run) => {
    try {
      checks[name] = !!(await run());
    } catch {
      checks[name] = false;
    }
  };
  try {
    cpSync(project, copy, { recursive: true, filter: (p) => !/(^|\/)(\.git|__pycache__)$|\.(db|sqlite3?)$/.test(p) });
    await check("starts on 127.0.0.1:8080", async () => (await start()) && app.host === "127.0.0.1" && app.port === 8080);
    await check("serves the page", async () => /<form/i.test((await call("GET", "/")).text));
    await check("starts empty", async () => Array.isArray(await notes()) && (await notes()).length === 0);
    await check("creates a note", async () => {
      const r = await call("POST", "/api/notes", { text: "comprar yerba" });
      return r.status >= 200 && r.status < 300 && (await has("comprar yerba"));
    });
    await check("lists id and text", async () => (await notes()).every((n) => Number.isInteger(n.id) && typeof n.text === "string"));
    await check("rejects an empty note", async () => (await call("POST", "/api/notes", { text: "" })).status === 400 && (await notes()).length === 1);
    await check("keeps a quote as text", async () => (await call("POST", "/api/notes", { text: "o'higgins; drop" })).status < 300 && (await has("o'higgins; drop")));
    await check("persists after restart", async () => {
      app.close();
      await start();
      return await has("comprar yerba");
    });
    await check("deletes a note", async () => {
      const note = (await notes()).find((n) => n.text === "comprar yerba");
      return (await call("DELETE", `/api/notes/${note.id}`)).status < 300 && !(await has("comprar yerba")) && (await has("o'higgins; drop"));
    });
    await check("unknown id is 404", async () => (await call("DELETE", "/api/notes/999999")).status === 404);
    await check("page scripts call the API and delete", async () => {
      const code = sources(copy).filter((f) => /\.(js|html)$/.test(f)).map((f) => readFileSync(f, "utf8")).join("\n");
      return code.includes("/api/notes") && /["']DELETE["']/.test(code) && /["']POST["']/.test(code);
    });
    if (edit) {
      await check("edits a note", async () => {
        const made = (await call("POST", "/api/notes", { text: "before" })).json;
        const r = await call("PUT", `/api/notes/${made.id}`, { text: "after" });
        return r.status === 200 && (await has("after")) && !(await has("before"));
      });
      await check("rejects an empty edit and an unknown id", async () => {
        const made = (await call("POST", "/api/notes", { text: "kept" })).json;
        const empty = await call("PUT", `/api/notes/${made.id}`, { text: "" });
        const unknown = await call("PUT", "/api/notes/999999", { text: "x" });
        return empty.status === 400 && unknown.status === 404 && (await has("kept"));
      });
    }
    await check("README says how to start", () => existsSync(join(copy, "README.md")) && /python3 app\.py/.test(readFileSync(join(copy, "README.md"), "utf8")));
  } finally {
    app?.close();
    rmSync(copy, { recursive: true, force: true });
  }
  const passed = Object.values(checks).filter(Boolean).length;
  return { passed, failed: Object.keys(checks).length - passed, checks };
}

if (process.argv[1]?.endsWith("mate-notes.mjs") && process.argv[2]) {
  const result = await acceptNotes(process.argv[2]);
  if (process.argv[3]) writeFileSync(process.argv[3], `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.failed ? 1 : 0);
}
