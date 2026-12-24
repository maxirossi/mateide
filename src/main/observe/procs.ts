import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import type { ProcessEvidence } from "../../shared";
import { t } from "../../i18n/index.ts";

// Is the Claude process of a session still there? Claude Code keeps a small registry of its live CLI processes in
// `~/.claude/sessions/<pid>.json` (pid, session id, cwd, the process start time, a self-reported status). It is not a documented
// contract, so it is treated as optional evidence: no file means "unknown", never "dead".
//
// What is read: only the `<pid>.json` files. The `*.key` files next to them hold peer tokens; they are never opened (a test checks it).
// What is checked: the process exists AND its start time (field 22 of /proc/<pid>/stat) equals `procStart` in the file, so a reused
// pid is not taken for the session. Without /proc (macOS, Windows) the pid is probed with signal 0 and the result is "unverified".
// Nothing is sent to the process and nothing is inspected beyond its existence and start time.

export interface ProcRecord {
  pid: number;
  sessionId: string;
  procStart: string;
  status: string | null;
  kind: string | null;
}

export interface ProcOptions {
  dir?: string;
  /** Test hook: the start time of a pid (null when it does not exist). Defaults to /proc. */
  startOf?: (pid: number) => Promise<string | null>;
  /** Test hook for platforms without /proc. */
  alive?: (pid: number) => boolean;
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const FILE = /^\d+\.json$/;

async function procStartOf(pid: number): Promise<string | null> {
  try {
    const s = await readFile(`/proc/${pid}/stat`, "utf8");
    // The command name (field 2) may contain spaces and parentheses: fields restart after the LAST ")".
    return s.slice(s.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}

const probe = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // exists but not ours: still there
  }
};

export class ProcessRegistry {
  private readonly dir: string;
  private readonly startOf: (pid: number) => Promise<string | null>;
  private readonly alive: (pid: number) => boolean;
  private readonly useStart: boolean;
  private readonly cache = new Map<string, { mtimeMs: number; rec: ProcRecord | null }>();
  /** The last process seen for each session: what lets "the file vanished and the pid is gone" read as "ended". */
  private readonly seen = new Map<string, ProcRecord>();
  private ev = new Map<string, ProcessEvidence>();
  private at = 0;
  private busy: Promise<void> | null = null;

  constructor(o: ProcOptions = {}) {
    this.dir = o.dir ?? join(homedir(), ".claude", "sessions");
    this.useStart = Boolean(o.startOf) || process.platform === "linux";
    this.startOf = o.startOf ?? procStartOf;
    this.alive = o.alive ?? probe;
  }

  /** Re-reads the registry at most every `minMs`. Cheap: a readdir, a stat per file, and the files that changed. */
  async refresh(now: number, minMs = 1500): Promise<void> {
    if (this.busy) return this.busy;
    if (now - this.at < minMs) return;
    this.at = now;
    this.busy = this.read().finally(() => void (this.busy = null));
    return this.busy;
  }

  evidence(sessionId: string): ProcessEvidence {
    return this.ev.get(sessionId) ?? { presence: "unknown", pid: null, reportedStatus: null, verified: false, source: t("Sin registro de proceso para esta sesión (puede ser headless, de otra máquina o de una versión sin registro).") };
  }

  private async read(): Promise<void> {
    let names: string[] = [];
    try {
      names = (await readdir(this.dir)).filter((n) => FILE.test(n));
    } catch {
      /* no registry: every session stays "unknown" */
    }
    const live = new Set(names);
    for (const k of this.cache.keys()) if (!live.has(k)) this.cache.delete(k);
    const bySession = new Map<string, ProcRecord[]>();
    for (const n of names) {
      const path = join(this.dir, n);
      let mt = 0;
      try {
        mt = (await stat(path)).mtimeMs;
      } catch {
        continue;
      }
      let c = this.cache.get(n);
      if (!c || c.mtimeMs !== mt) {
        let rec: ProcRecord | null = null;
        try {
          const o = JSON.parse(await readFile(path, "utf8"));
          if (Number.isInteger(o.pid) && typeof o.sessionId === "string" && UUID.test(o.sessionId)) rec = { pid: o.pid, sessionId: o.sessionId, procStart: String(o.procStart ?? ""), status: typeof o.status === "string" ? o.status : null, kind: typeof o.kind === "string" ? o.kind : null };
        } catch {
          /* being written, or not JSON */
        }
        c = { mtimeMs: mt, rec };
        this.cache.set(n, c);
      }
      if (c.rec) (bySession.get(c.rec.sessionId) ?? bySession.set(c.rec.sessionId, []).get(c.rec.sessionId)!).push(c.rec);
    }
    const next = new Map<string, ProcessEvidence>();
    const ids = new Set([...bySession.keys(), ...this.seen.keys()]);
    for (const id of ids) {
      let found: ProcessEvidence | null = null;
      // A session can have several records over time (resumed): any live one wins.
      for (const rec of bySession.get(id) ?? []) {
        const e = await this.check(rec);
        if (e.presence === "alive") { found = e; break; }
        found ??= e;
      }
      if (!found) {
        const old = this.seen.get(id);
        if (old) found = await this.check(old, t("El registro desapareció; ")); // the file is gone: is the process?
      }
      if (found) next.set(id, found);
      if (found?.presence === "alive") this.seen.set(id, bySession.get(id)?.find((r) => r.pid === found!.pid) ?? this.seen.get(id)!);
    }
    this.ev = next;
    if (this.seen.size > 200) for (const k of [...this.seen.keys()].slice(0, this.seen.size - 200)) this.seen.delete(k);
  }

  private async check(rec: ProcRecord, prefix = ""): Promise<ProcessEvidence> {
    const base = { pid: rec.pid, reportedStatus: rec.status };
    if (this.useStart) {
      const start = await this.startOf(rec.pid);
      if (start === null) return { ...base, presence: "ended", verified: true, source: t("{prefix}el proceso {pid} ya no existe.", { prefix, pid: rec.pid }) };
      if (rec.procStart && start !== rec.procStart) return { ...base, presence: "ended", verified: true, source: t("{prefix}el pid {pid} lo usa otro proceso (otra hora de inicio).", { prefix, pid: rec.pid }) };
      return { ...base, presence: "alive", verified: Boolean(rec.procStart), source: t("{prefix}proceso {pid} vivo, hora de inicio verificada.", { prefix, pid: rec.pid }) };
    }
    return this.alive(rec.pid) ? { ...base, presence: "alive", verified: false, source: t("{prefix}proceso {pid} existe (sin verificar su hora de inicio en esta plataforma).", { prefix, pid: rec.pid }) } : { ...base, presence: "ended", verified: false, source: t("{prefix}el proceso {pid} no responde a la sonda de existencia.", { prefix, pid: rec.pid }) };
  }
}
