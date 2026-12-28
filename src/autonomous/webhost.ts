// Runs a generated web application without any network: inside the sandbox, sockets are replaced by in-memory ones
// built on socketpair (socket() itself stays forbidden). Requests travel over stdin and fd 3 of the confined process.
import { spawnConfined, type ConfinedProcess, type ExecOptions } from "./sandbox.ts";

/** Loaded before the application. It records where the server asks to listen and feeds it the test requests. */
const HOST = String.raw`
import base64, collections, json, os, runpy, socket, sys, threading, time, _socket

entry = sys.argv[1]
_Real = socket.socket
listeners, ready = {}, threading.Event()

class Virtual(_Real):
    def __init__(self, family=-1, type=-1, proto=-1, fileno=None):
        self._virtual = fileno is None and family in (-1, socket.AF_INET)
        if not self._virtual:
            _Real.__init__(self, family, type, proto, fileno)
            return
        mine, bell = _socket.socketpair()
        fd = mine.detach()
        _Real.__init__(self, socket.AF_UNIX, socket.SOCK_STREAM, 0, fd)
        self._bell, self._address, self._pending = bell, ("0.0.0.0", 0), collections.deque()

    def setsockopt(self, *a):
        if not self._virtual:
            return _Real.setsockopt(self, *a)

    def bind(self, address):
        if not self._virtual:
            return _Real.bind(self, address)
        self._address = (address[0], address[1])

    def getsockname(self):
        return self._address if self._virtual else _Real.getsockname(self)

    def listen(self, *a):
        if not self._virtual:
            return _Real.listen(self, *a)
        listeners[self._address[1]] = self
        ready.set()

    def accept(self):
        if not self._virtual:
            return _Real.accept(self)
        self.recv(1)
        return self._pending.popleft(), ("127.0.0.1", 50000)

socket.socket = Virtual
socket.getfqdn = lambda name="": name or "localhost"

def exchange(request):
    listener = next(iter(listeners.values()))
    server, client = socket.socketpair()
    listener._pending.append(server)
    listener._bell.send(b"x")
    body = base64.b64decode(request.get("body", ""))
    head = "%s %s HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Length: %d\r\n" % (request["method"], request["path"], len(body))
    head += "".join("%s: %s\r\n" % kv for kv in request.get("headers", {}).items())
    client.settimeout(5)
    client.sendall(head.encode("latin-1") + b"\r\n" + body)
    data = b""
    try:
        while len(data) < 2_000_000:
            chunk = client.recv(65536)
            if not chunk:
                break
            data += chunk
            top, sep, rest = data.partition(b"\r\n\r\n")
            if sep:
                length = [l.split(b":", 1)[1] for l in top.lower().split(b"\r\n") if l.startswith(b"content-length:")]
                if length and len(rest) >= int(length[0]):
                    break
    except (socket.timeout, ConnectionResetError, BrokenPipeError):
        pass
    finally:
        client.close()
    top, _, rest = data.partition(b"\r\n\r\n")
    lines = top.decode("latin-1").split("\r\n")
    status = int(lines[0].split()[1]) if lines and len(lines[0].split()) > 1 else 0
    headers = dict((k.lower(), v.strip()) for k, v in (l.split(":", 1) for l in lines[1:] if ":" in l))
    return {"status": status, "headers": headers, "body": base64.b64encode(rest).decode()}

def reply(value):
    os.write(3, (json.dumps(value) + "\n").encode())

def pump():
    if not ready.wait(10):
        reply({"ready": False, "error": "the application never started listening"})
        os._exit(3)
    host, port = next(iter(listeners.values()))._address
    reply({"ready": True, "host": host, "port": port})
    time.sleep(0.05)
    for line in sys.stdin:
        try:
            reply(exchange(json.loads(line)))
        except Exception as e:
            reply({"status": 0, "headers": {}, "body": "", "error": "%s: %s" % (type(e).__name__, e)})
    os._exit(0)

threading.Thread(target=pump, daemon=True).start()
sys.path.insert(0, os.path.dirname(os.path.abspath(entry)))
sys.argv = [entry]
runpy.run_path(entry, run_name="__main__")
if not ready.is_set():
    reply({"ready": False, "error": "the program finished without starting a server"})
`;

export interface HttpResponse { status: number; headers: Record<string, string>; body: Buffer; error?: string }
export interface WebApp {
  host: string;
  port: number;
  request(method: string, path: string, body?: string | Buffer, headers?: Record<string, string>): Promise<HttpResponse>;
  /** Everything the application printed to stderr so far. */
  log(): string;
  close(): void;
}

/** Starts `entry` of a writable copy of the project. Rejects with the program's own error when it does not come up. */
export async function startWebApp(copy: string, entry: string, options: Partial<ExecOptions> = {}): Promise<WebApp> {
  const child: ConfinedProcess = spawnConfined({ cwd: copy, readOnly: [copy], writable: [copy], args: ["-c", HOST, entry], timeoutMs: options.timeoutMs ?? 30 * 60_000, signal: options.signal });
  const waiting: ((line: string | null) => void)[] = [];
  const lines: string[] = [];
  let buffer = "";
  let log = "";
  let closed = false;
  child.report((chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      const next = waiting.shift();
      if (next) next(line);
      else lines.push(line);
    }
  });
  child.stderr((chunk) => (log = (log + chunk).slice(-8000)));
  child.closed.then(() => {
    closed = true;
    for (const next of waiting.splice(0)) next(null);
  });
  const read = () => new Promise<string | null>((done) => (lines.length ? done(lines.shift()!) : closed ? done(null) : waiting.push(done)));
  const first = await read();
  const hello = first ? (JSON.parse(first) as { ready: boolean; host?: string; port?: number; error?: string }) : null;
  if (!hello?.ready) {
    child.kill();
    throw new Error(`${hello?.error ?? "the application stopped while starting"}\n${log.trim().slice(-900)}`);
  }
  let queue: Promise<unknown> = Promise.resolve();
  return {
    host: hello.host!,
    port: hello.port!,
    log: () => log,
    close: () => child.kill(),
    request: (method, path, body = "", headers = {}) => {
      // One request at a time, so answers cannot be crossed.
      const result = queue.then(async (): Promise<HttpResponse> => {
        child.write(`${JSON.stringify({ method, path, headers, body: Buffer.from(body).toString("base64") })}\n`);
        const line = await read();
        if (line === null) return { status: 0, headers: {}, body: Buffer.alloc(0), error: `the application stopped\n${log.trim().slice(-900)}` };
        const r = JSON.parse(line) as { status: number; headers: Record<string, string>; body: string; error?: string };
        return { ...r, body: Buffer.from(r.body, "base64") };
      });
      queue = result.catch(() => {});
      return result;
    },
  };
}
