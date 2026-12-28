// Before a web project is generated, a diagnostic application that is not part of the product proves the environment
// can run one. A failure here, or later inside the standard library, is nobody's code to fix.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Sandbox } from "./sandbox.ts";
import { startWebApp } from "./webhost.ts";

export interface PreflightCheck { name: string; ok: boolean; detail: string }
export interface Preflight { ok: boolean; checks: PreflightCheck[] }

const PROBE = String.raw`
import json, mimetypes, os, socket, sqlite3, tempfile
out = []
def check(name, run):
    try:
        run()
        out.append({"name": name, "ok": True, "detail": ""})
    except Exception as e:
        out.append({"name": name, "ok": False, "detail": "%s: %s" % (type(e).__name__, e)})
def database():
    c = sqlite3.connect("data.db")
    c.execute("create table t (x)")
    c.execute("insert into t values (1)")
    c.commit()
    assert c.execute("select x from t").fetchone() == (1,)
def data_file():
    with open("data.txt", "w") as f:
        f.write("ok")
    assert open("data.txt").read() == "ok"
def temporary():
    with tempfile.TemporaryDirectory() as d:
        open(os.path.join(d, "x"), "w").close()
def mime():
    mimetypes.init()
    assert mimetypes.guess_type("a.css")[0] == "text/css"
def refused(run):
    def inner():
        try:
            run()
        except PermissionError:
            return
        raise AssertionError("it was allowed")
    return inner
check("sqlite", database)
check("data files", data_file)
check("temporary directories", temporary)
check("mime types", mime)
check("no network", refused(lambda: socket.socket()))
check("no access outside the project", refused(lambda: open("/etc/passwd")))
print(json.dumps(out))
`;

const SERVER = `from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
ThreadingHTTPServer(("127.0.0.1", 8080), SimpleHTTPRequestHandler).serve_forever()
`;

export async function runPreflight(sandbox: Sandbox, signal?: AbortSignal): Promise<Preflight> {
  const dir = mkdtempSync(join(tmpdir(), "mate-preflight-"));
  const checks: PreflightCheck[] = [];
  const add = (name: string, ok: boolean, detail = "") => checks.push({ name, ok, detail });
  try {
    writeFileSync(join(dir, "app.py"), SERVER);
    writeFileSync(join(dir, "page.html"), "<!doctype html><html></html>\n");
    const r = await sandbox.python({ cwd: dir, readOnly: [dir], writable: [dir], args: ["-c", PROBE], timeoutMs: 30_000, signal });
    if (r.unavailable || r.exitCode !== 0) add("python", false, r.unavailable ?? r.stderr.slice(-600));
    else {
      add("python", true);
      checks.push(...(JSON.parse(r.stdout) as PreflightCheck[]));
    }
    try {
      const app = await startWebApp(dir, join(dir, "app.py"), { timeoutMs: 30_000, signal });
      const page = await app.request("GET", "/page.html");
      app.close();
      add("http server and static files", page.status === 200 && /text\/html/.test(page.headers["content-type"] ?? ""), page.status === 200 ? "" : app.log().slice(-600));
    } catch (e) {
      add("http server and static files", false, e instanceof Error ? e.message.slice(-600) : String(e));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return { ok: checks.every((c) => c.ok), checks };
}

/**
 * What in this output is the environment's fault: the standard library was refused a file of the system. The same
 * refusal raised by a line of the project is the project's defect, and returns null.
 */
export function environmentProblem(output: string): string | null {
  if (/Landlock ABI|seccomp filter|cannot create the Landlock ruleset/.test(output)) return output.trim().split("\n").pop()!;
  let frame = "";
  for (const line of output.split("\n")) {
    const file = /^\s*File "([^"]+)"/.exec(line);
    if (file) frame = file[1];
    else if (/^PermissionError: /.test(line) && /^(\/usr\/|<frozen )/.test(frame) && /'\/(etc|usr|proc|sys|var)\//.test(line)) return line;
  }
  return null;
}
