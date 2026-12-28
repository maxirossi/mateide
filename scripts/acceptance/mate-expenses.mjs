// Black-box acceptance of a generated MateExpenses. The application runs confined (no network) on a copy; a proxy of
// ours on 127.0.0.1 lets a real browser reach it. Run: node scripts/acceptance/mate-expenses.mjs <project> <outDir>
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startWebApp } from "../../src/autonomous/webhost.ts";
import { browse } from "./mate-expenses-ui.mjs";

const [project, out] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const copy = mkdtempSync(join(tmpdir(), "mate-expenses-acceptance-"));
cpSync(project, copy, { recursive: true, filter: (s) => !/(^|\/)(\.git|__pycache__)$/.test(s) && !/\.(db|sqlite3?)$/.test(s) });
const checks = [];
const check = (scenario, name, ok, detail = "") => checks.push({ scenario, name, ok: !!ok, detail: String(detail).slice(0, 400) });
const sources = (dir = "") => readdirSync(join(copy, dir), { withFileTypes: true }).flatMap((e) => (e.name.startsWith(".") ? [] : e.isDirectory() ? sources(join(dir, e.name)) : [join(dir, e.name)]));

let app = null;
let server = null;
const start = async () => (app = await startWebApp(copy, join(copy, "app.py"), { timeoutMs: 20 * 60_000 }));
try {
  const files = sources();
  const code = files.filter((f) => /\.(py|html|css|js)$/.test(f)).map((f) => readFileSync(join(copy, f), "utf8")).join("\n");
  const readme = existsSync(join(copy, "README.md")) ? readFileSync(join(copy, "README.md"), "utf8") : "";
  check("J", "README says how to start and where to open", /python3 app\.py/.test(readme) && /127\.0\.0\.1:8080|localhost:8080/.test(readme));
  check("J", "no external resources", !/(src|href)=["']https?:\/\/(?!127\.0\.0\.1|localhost|www\.w3\.org)|fetch\(["'`]https?:\/\/(?!127|localhost)/i.test(code));
  check("J", "SQL is parameterized", !/execute\w*\(\s*(f["']|["'][^"']*["']\s*(%|\+|\.format))/.test(code));
  await start();
  check("H", "server listens on 127.0.0.1:8080", app.host === "127.0.0.1" && app.port === 8080, `${app.host}:${app.port}`);
  const home = await app.request("GET", "/");
  check("H", "GET / serves the page", home.status === 200 && /<html|<!doctype/i.test(home.body.toString()), home.status);
  check("I", "malformed request does not crash the server", (await app.request("POST", "/api/transactions", "{not json", { "Content-Type": "application/json" })).status !== 0 && (await app.request("GET", "/")).status === 200);
  check("J", "database is created on first run", sources().some((f) => /\.(db|sqlite3?)$/.test(f)));

  server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (req.url === "/__restart") {
      app.close();
      try {
        await start();
        check("E", "the application restarts", true);
      } catch (e) {
        check("E", "the application restarts", false, e.message);
      }
      return res.end("restarted");
    }
    const headers = req.headers["content-type"] ? { "Content-Type": req.headers["content-type"] } : {};
    let r = await app.request(req.method, req.url, Buffer.concat(chunks), headers);
    // A dropped read is retried once; writes are never repeated.
    if (!r.status && req.method === "GET") r = await app.request("GET", req.url, "", headers);
    delete r.headers["content-length"];
    delete r.headers["transfer-encoding"];
    res.writeHead(r.status || 502, r.headers);
    res.end(r.body);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  checks.push(...(await browse(`http://127.0.0.1:${server.address().port}`, out)));
} catch (e) {
  check("H", "server starts with python3 app.py", false, e.message);
} finally {
  app?.close();
  server?.close();
  rmSync(copy, { recursive: true, force: true });
}
const passed = checks.filter((c) => c.ok).length;
const suite = createHash("sha256").update(readFileSync(new URL(import.meta.url))).update(readFileSync(new URL("./mate-expenses-ui.mjs", import.meta.url))).digest("hex").slice(0, 16);
writeFileSync(join(out, "acceptance.json"), `${JSON.stringify({ suite, passed, failed: checks.length - passed, checks }, null, 2)}\n`);
console.log(`\nacceptance ${passed}/${checks.length} (suite ${suite})`);
process.exit(0);
