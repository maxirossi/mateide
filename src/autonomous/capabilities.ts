// What the sandbox of this machine can really execute. Planner, architect and QA get this before choosing how to test,
// and the engine uses it again so that a plan which ignores it cannot end as completed.
import type { Sandbox } from "./sandbox.ts";

export const TEST_LEVELS = ["UNIT", "INTEGRATION_IN_PROCESS", "INTEGRATION_HTTP", "E2E"] as const;
export type TestLevel = (typeof TEST_LEVELS)[number];
export type Runner = "unittest" | "node";
/** Ordered: each one shows more than the one before. */
export const SMOKE_LEVELS = ["MODULE_IMPORT", "IN_PROCESS", "APPLICATION_START", "HTTP_LOOPBACK", "USER_JOURNEY"] as const;
export type SmokeLevel = (typeof SMOKE_LEVELS)[number];

export interface SandboxCapabilities {
  backend: string;
  runners: Record<Runner, boolean>;
  sockets: boolean;
  /** A network of its own with only loopback. No backend offers it yet: see the architecture decision. */
  loopback: boolean;
  levels: Record<TestLevel, boolean>;
  /** Which smoke levels this backend can actually demonstrate. */
  smoke: Record<SmokeLevel, boolean>;
  reasons: Partial<Record<TestLevel | Runner, string>>;
}

/** A future backend (isolated loopback, enabled by the person) only has to answer this differently. */
export interface CapableSandbox extends Sandbox {
  capabilities?(): Promise<SandboxCapabilities>;
}

export async function detectCapabilities(sandbox: CapableSandbox): Promise<SandboxCapabilities> {
  if (sandbox.capabilities) return sandbox.capabilities();
  // The probe of the current backend succeeds only when a socket cannot be created.
  const probe = await sandbox.probe();
  const why = probe.ok ? "" : probe.error;
  const noSockets = probe.ok ? "The sandbox cannot create sockets, and this machine has no unprivileged way to isolate a loopback network." : why;
  return {
    backend: probe.ok ? "landlock-seccomp" : "unavailable",
    runners: { unittest: probe.ok, node: false },
    sockets: false,
    loopback: false,
    levels: { UNIT: probe.ok, INTEGRATION_IN_PROCESS: probe.ok, INTEGRATION_HTTP: false, E2E: false },
    smoke: { MODULE_IMPORT: probe.ok, IN_PROCESS: probe.ok, APPLICATION_START: false, HTTP_LOOPBACK: false, USER_JOURNEY: false },
    reasons: {
      node: "The sandbox only runs Python.",
      INTEGRATION_HTTP: noSockets,
      E2E: noSockets,
      ...(!probe.ok && { UNIT: why, INTEGRATION_IN_PROCESS: why, unittest: why }),
    },
  };
}

/** Why a suite cannot run here, or null. */
export function unsupportedReason(c: SandboxCapabilities, level: TestLevel, runner: Runner): string | null {
  if (!c.runners[runner]) return c.reasons[runner] ?? `There is no ${runner} runner in the sandbox.`;
  return c.levels[level] ? null : (c.reasons[level] ?? `${level} tests cannot run in this sandbox.`);
}

/** Goes into the prompts of whoever designs the tests. */
export function capabilityBrief(c: SandboxCapabilities, helper = true): string {
  const yes = TEST_LEVELS.filter((l) => c.levels[l]);
  const no = TEST_LEVELS.filter((l) => !c.levels[l]);
  return [
    `Test environment. Available levels: ${yes.join(", ") || "none"}. Not available: ${no.join(", ") || "none"}.`,
    `Runners: ${Object.entries(c.runners).filter(([, ok]) => ok).map(([r]) => r).join(", ") || "none"}.`,
    !c.sockets && "No sockets: never start a server or open a connection in a test. Test HTTP by calling the request handler in process" + (helper ? ", with tests/inprocess_http.py." : ", giving it an in-memory connection."),
    "A test that needs something unavailable is recorded as UNSUPPORTED_ENVIRONMENT, never as passed, and if it is mandatory the work cannot be completed.",
  ].filter(Boolean).join("\n");
}

/** Written into projects MateIDE creates (tests/inprocess_http.py), so their tests also run outside MateIDE. */
export const INPROCESS_HTTP = `"""Drive an http.server handler in memory: no socket is created."""
import io
import json


class _Connection:
    def __init__(self, data):
        self._in = io.BytesIO(data)
        self.sent = bytearray()

    def makefile(self, *args, **kwargs):
        return self._in

    def sendall(self, data):
        self.sent.extend(data)

    def settimeout(self, value):
        pass

    def setsockopt(self, *args):
        pass


def request(handler_class, method, path, body=None, headers=None, server=None, host="127.0.0.1"):
    """Returns (status, headers, body). A dict or list body is sent as JSON."""
    headers = {"Host": host, "Connection": "close", **(headers or {})}
    if isinstance(body, (dict, list)):
        body = json.dumps(body)
        headers.setdefault("Content-Type", "application/json")
    data = body.encode() if isinstance(body, str) else (body or b"")
    if data or method in ("POST", "PUT", "PATCH"):
        headers.setdefault("Content-Length", str(len(data)))
    head = f"{method} {path} HTTP/1.1\\r\\n" + "".join(f"{k}: {v}\\r\\n" for k, v in headers.items()) + "\\r\\n"
    connection = _Connection(head.encode("latin-1") + data)
    handler_class(connection, (host, 0), server)
    top, _, payload = bytes(connection.sent).partition(b"\\r\\n\\r\\n")
    lines = top.decode("latin-1").split("\\r\\n")
    return int(lines[0].split()[1]), dict(line.split(": ", 1) for line in lines[1:]), payload
`;
