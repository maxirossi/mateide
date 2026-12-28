// Spike (M4.1): can generated code use HTTP on its own loopback and nothing else, without root and without touching
// the system? A mechanism counts only if the effect is observed; an exit code proves nothing.
import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { pathToFileURL } from "node:url";

/** Runs inside the candidate environment and reports what it can reach. */
const PROBE = `
import json, socket, sys
def reach(host, port):
    try:
        socket.create_connection((host, port), 2).close(); return True
    except OSError:
        return False
def route(host):
    # Connecting a datagram socket only looks up a route: nothing is sent.
    try:
        socket.socket(socket.AF_INET, socket.SOCK_DGRAM).connect((host, 9)); return True
    except OSError:
        return False
loop = False
try:
    s = socket.socket(); s.bind(("127.0.0.1", 0)); s.listen(); loop = reach("127.0.0.1", s.getsockname()[1])
except OSError:
    pass
print(json.dumps({"ran": True, "interfaces": sorted(n for _, n in socket.if_nameindex()), "loopback": loop,
                  "hostService": reach("127.0.0.1", int(sys.argv[1])), "external": route("192.0.2.1")}))
`;

export const isolated = (r) => r.ran === true && Array.isArray(r.interfaces) && r.interfaces.join() === "lo" && r.loopback === true && r.hostService === false && r.external === false;

const MECHANISMS = {
  "unshare (user + net namespace)": ["unshare", ["--user", "--map-root-user", "--net"]],
  "bubblewrap --unshare-net": ["bwrap", ["--unshare-net", "--die-with-parent", "--ro-bind", "/", "/", "--"]],
  "systemd-run PrivateNetwork=yes": ["systemd-run", ["--user", "--pipe", "--wait", "-q", "-p", "PrivateNetwork=yes"]],
};

const run = (file, args) => new Promise((done) => execFile(file, args, { timeout: 30_000 }, (error, stdout, stderr) => done({ error, stdout, stderr })));

export async function spike() {
  // Stands for any service of the person's machine.
  const host = createServer((s) => s.end());
  await new Promise((r) => host.listen(0, "127.0.0.1", r));
  const port = String(host.address().port);
  const results = {};
  for (const [name, [file, args]] of Object.entries({ "control (no isolation)": ["/usr/bin/env", []], ...MECHANISMS })) {
    const r = await run(file, [...args, "/usr/bin/python3", "-I", "-c", PROBE, port]);
    let report;
    try {
      report = JSON.parse(r.stdout.trim().split("\n").at(-1));
    } catch {
      report = { ran: false, error: (r.stderr.trim() || String(r.error?.code)).split("\n")[0].slice(0, 160) };
    }
    results[name] = { ...report, isolated: isolated(report) };
  }
  host.close();
  return results;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const results = await spike();
  console.log(JSON.stringify(results, null, 2));
  const found = Object.entries(results).filter(([, r]) => r.isolated).map(([n]) => n);
  console.log(found.length ? `SUPPORTED: ${found.join(", ")}` : "UNSUPPORTED: no unprivileged mechanism isolates the network here. The sandbox stays as it is.");
}
