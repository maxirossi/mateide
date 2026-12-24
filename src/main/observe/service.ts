import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import type { ObserveDetailResult, ObserveEvent, ObserveSnapshotResult, ObservedSession, SourceAvailability } from "../../shared";
import { encodeCwd, projectsRoot } from "../transcript";
import { DEFAULT_ATTENTION_CONFIG, type AttentionConfig } from "./attention";
import { ProcessRegistry } from "./procs";
import { applyLine, markGap, newAcc, type FileAcc } from "./reduce";
import { createStopStore, type StopStore } from "./stops";
import { tailRead, type TailState } from "./tail";
import { buildSession, sessionKey, type FileInput, type SubInput } from "./view";
import { t as tr } from "../../i18n/index.ts";

// The one observation service. One scheduler walks every watched repo; each transcript is followed by byte offset, so a tick
// costs a stat per tracked file plus the bytes that were appended. Views (Live Tasks, Workspaces, and what comes next) read the
// same registry instead of scanning the files themselves. The registry is only a cache: it is rebuilt from the transcripts.
// It must not import the database, the notes or anything of the renderer (a test enforces it).

const SESSION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export interface WorktreeRef { id: string; path: string; branch: string | null }
export interface ScopeInfo { repoId: string; worktrees: WorktreeRef[] }
export type ScopeResolver = (root: string) => Promise<ScopeInfo | null>;

export interface ObserverOptions {
  projects?: string;
  resolveScope?: ScopeResolver;
  stops?: StopStore;
  now?: () => number;
  tickMs?: number;
  /** Sessions with activity in this window are followed; older ones are released from memory. */
  windowMs?: number;
  /** Where Claude Code keeps its live-process registry (default ~/.claude/sessions). */
  procs?: ProcessRegistry;
  attention?: Partial<AttentionConfig>;
}

interface FileEntry {
  path: string;
  tail: TailState | null;
  acc: FileAcc;
  availability: SourceAvailability;
  lastReadMs: number;
  mtimeMs: number;
  partial: boolean;
}

interface SubEntry extends FileEntry {
  id: string;
  metaPath: string;
  metaMtime: number;
  meta: Record<string, any>;
}

interface SessionEntry {
  id: string;
  /** The worktree that owns it: from the transcript's cwd once known, else the one whose folder it was found in (inferred), else none. */
  wt: WorktreeRef | null;
  dir: string;
  /** Why the worktree is only inferred, when it is. */
  note: string | null;
  /** The latest cwd already compared with the owner (a session can `cd` out of its worktree). */
  checkedCwd: string;
  procSig: string;
  main: FileEntry;
  subs: Map<string, SubEntry>;
  attributed: boolean;
  seenInDir: boolean;
  sig: string;
  view: ObservedSession | null;
  /** Something it is built from changed since the view was last built. */
  dirty: boolean;
}

interface Scope {
  root: string;
  info: ScopeInfo | null;
  infoAt: number;
  sessions: Map<string, SessionEntry>;
  cold: Map<string, number>;
  excluded: Set<string>;
  /** The worktree list was reported changed (a worktree was created or removed): read it again at the next scan. */
  infoStale: boolean;
  /** Signature of the worktree list the ownership decisions were made against. */
  sig: string;
  again: boolean;
  wts: { wt: WorktreeRef; lex: string; real: string }[];
  pendingRemoved: string[];
  owners: Map<string, { wt: WorktreeRef | null; why: string }>;
  detected: Map<string, number>;
  listeners: Set<(ev: ObserveEvent) => void>;
  seq: number;
  scannedAt: number;
  scanning: Promise<void> | null;
  lastUsed: number;
  lastHb: number;
  error: string | null;
}

const INFO_MS = 30_000; // how long the worktree list of a repo is trusted
const COLD_MS = 15_000; // how often a session outside the window is looked at again
const SCOPE_IDLE_MS = 60_000; // an unwatched repo is dropped from memory after this
const HEARTBEAT_MS = 30_000;
const YIELD_EVERY = 400;

const yieldNow = () => new Promise<void>((r) => setImmediate(r));

const infoSig = (i: ScopeInfo | null) => (i ? `${i.repoId}|${i.worktrees.map((w) => `${w.id}=${w.path}`).sort().join(";")}` : "");

/** The first cwd a transcript records, from its first 64 KB: enough to decide who owns it without reading (or following) the whole file. */
async function peekCwd(path: string): Promise<string> {
  let fh;
  try {
    fh = await open(path, "r");
  } catch {
    return "";
  }
  try {
    const buf = Buffer.alloc(64 * 1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    for (const line of buf.subarray(0, bytesRead).toString("utf8").split("\n")) {
      if (!line.includes('"cwd"')) continue;
      try {
        const o = JSON.parse(line);
        if (typeof o.cwd === "string" && o.cwd) return o.cwd;
      } catch {
        /* a cut or non-JSON line */
      }
    }
    return "";
  } catch {
    return "";
  } finally {
    await fh.close().catch(() => undefined);
  }
}

const exists = (p: string) => stat(p).then(() => true, () => false);

const WHY: Record<string, string> = {
  nested: "El cwd está dentro de un repositorio anidado (tiene su propio .git) dentro de este worktree: no se puede asegurar a cuál pertenece.",
  ambiguous: "El cwd coincide con más de un worktree (rutas equivalentes): no se puede asegurar a cuál pertenece.",
};

function isInside(cwd: string, dir: string): boolean {
  const c = resolve(cwd);
  const d = resolve(dir);
  return c === d || c.startsWith(d.endsWith(sep) ? d : d + sep);
}

export class Observer {
  private readonly base: string;
  private resolver: ScopeResolver | null;
  private readonly stops: StopStore;
  private readonly now: () => number;
  private readonly tickMs: number;
  private readonly windowMs: number;
  private readonly procs: ProcessRegistry;
  private readonly attn: AttentionConfig;
  private readonly realCache = new Map<string, string>();
  private readonly scopes = new Map<string, Scope>();
  private timer: NodeJS.Timeout | null = null;

  constructor(o: ObserverOptions = {}) {
    this.base = o.projects ?? projectsRoot();
    this.resolver = o.resolveScope ?? null;
    this.stops = o.stops ?? createStopStore(null);
    this.now = o.now ?? Date.now;
    this.tickMs = o.tickMs ?? 2000;
    this.windowMs = o.windowMs ?? 20 * 60_000;
    this.procs = o.procs ?? new ProcessRegistry();
    this.attn = { ...DEFAULT_ATTENTION_CONFIG, ...o.attention };
  }

  /** Where the worktrees of a repo come from (set by the workspaces module, which owns that knowledge). */
  setResolver(r: ScopeResolver): void {
    this.resolver = r;
  }

  private scope(root: string): Scope {
    let s = this.scopes.get(root);
    if (!s) {
      s = { root, info: null, infoAt: 0, infoStale: false, sig: "", again: false, wts: [], pendingRemoved: [], owners: new Map(), detected: new Map(), sessions: new Map(), cold: new Map(), excluded: new Set(), listeners: new Set(), seq: 0, scannedAt: 0, scanning: null, lastUsed: this.now(), lastHb: this.now(), error: null };
      this.scopes.set(root, s);
    }
    s.lastUsed = this.now();
    return s;
  }

  // ---------- public API ----------

  /** Starts (or joins) the stream of one repo. Call this before `snapshot`: events that arrive in between carry a revision. */
  subscribe(root: string, listener: (ev: ObserveEvent) => void): () => void {
    const s = this.scope(root);
    s.listeners.add(listener);
    this.ensureTimer();
    void this.scan(s);
    return () => {
      s.listeners.delete(listener);
      s.lastUsed = this.now();
    };
  }

  async snapshot(root: string): Promise<ObserveSnapshotResult> {
    const s = this.scope(root);
    if (s.scanning) await s.scanning;
    else if (!s.scannedAt) await this.scan(s);
    if (!s.info || (s.error && s.sessions.size === 0)) return { ok: false, error: s.error ?? tr("No se pudo leer los worktrees del repositorio (¿es un repo git?).") };
    return { ok: true, root, repoId: s.info.repoId, seq: s.seq, generatedAt: this.now(), sessions: this.views(s), excluded: s.excluded.size };
  }

  /** Sessions of a repo for another view (Workspaces). Reuses the registry; scans only when it is older than `maxAgeMs`. */
  async sessions(root: string, maxAgeMs = 5000): Promise<ObservedSession[]> {
    const s = this.scope(root);
    if (s.scanning) await s.scanning;
    else if (this.now() - s.scannedAt >= maxAgeMs) await this.scan(s);
    return this.views(s);
  }

  detail(root: string, key: string, agentId: string): ObserveDetailResult {
    const s = this.scopes.get(root);
    const e = s && [...s.sessions.values()].find((x) => x.view?.key === key);
    if (!e) return { ok: false, error: tr("La sesión ya no está en observación.") };
    const f = agentId === e.id ? e.main : e.subs.get(agentId);
    if (!f) return { ok: false, error: tr("El agente ya no está en observación.") };
    return { ok: true, detail: { brief: f.acc.brief, recent: f.acc.recent.slice(), processes: [...f.acc.procs.values()].slice(-8) } };
  }

  /** The person stopped this session from Mate. Recorded per repo, worktree and session; refreshed right away. */
  markStopped(root: string, sessionId: string): void {
    const s = this.scopes.get(root);
    if (!s || !s.info) return;
    for (const e of s.sessions.values()) if (e.id === sessionId) { this.stops.mark(sessionKey(s.info.repoId, e.wt?.id ?? null, e.id), this.now()); e.dirty = true; }
    void this.scan(s);
  }

  /** The worktree list of a repo changed (one was created, repaired or removed): read it again now, not at the next 30 s refresh. */
  invalidate(root: string): void {
    const s = this.scopes.get(root);
    if (!s) return;
    s.infoStale = true;
    if (s.scanning) s.again = true; // the scan in flight may have read the old list: go once more when it ends
    else if (s.listeners.size > 0) void this.scan(s);
  }

  /** A caller that just read the worktree list anyway hands it over: if it differs from ours, adopt it and rescan. */
  offerScope(root: string, info: ScopeInfo): void {
    const s = this.scopes.get(root);
    if (!s) return;
    if (infoSig(s.info) === infoSig(info)) {
      s.infoAt = this.now();
      return;
    }
    s.info = info;
    s.infoAt = this.now();
    s.infoStale = false;
    s.error = null;
    if (s.scanning) s.again = true;
    else if (s.listeners.size > 0) void this.scan(s);
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.scopes.clear();
  }

  // ---------- scheduler ----------

  private ensureTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.tickMs);
    this.timer.unref();
  }

  private tick(): void {
    const now = this.now();
    for (const s of this.scopes.values()) {
      if (s.listeners.size > 0) {
        void this.scan(s);
        if (now - s.lastHb >= HEARTBEAT_MS) {
          s.lastHb = now;
          this.emit(s, { type: "hb", root: s.root, seq: s.seq });
        }
      } else if (now - s.lastUsed > SCOPE_IDLE_MS && !s.scanning) {
        this.scopes.delete(s.root); // nobody looks at it: release its memory
      }
    }
    if (this.scopes.size === 0 && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private emit(s: Scope, ev: ObserveEvent): void {
    for (const l of [...s.listeners]) {
      try {
        l(ev);
      } catch {
        /* a failing listener must not stop the others */
      }
    }
  }

  private views(s: Scope): ObservedSession[] {
    return [...s.sessions.values()].flatMap((e) => (e.view ? [e.view] : [])).sort((a, b) => b.lastActivityMs - a.lastActivityMs || a.key.localeCompare(b.key));
  }

  // ---------- scanning ----------

  private scan(s: Scope): Promise<void> {
    if (!s.scanning)
      s.scanning = this.doScan(s)
        .catch((e) => void ((s.error = String(e?.message ?? e)), (s.scannedAt = this.now())))
        .finally(() => {
          s.scanning = null;
          if (s.again) {
            s.again = false;
            void this.scan(s);
          }
        });
    return s.scanning;
  }

  private async real(path: string): Promise<string> {
    const hit = this.realCache.get(path);
    if (hit !== undefined) return hit;
    const r = await realpath(path).catch(() => path);
    if (this.realCache.size > 2000) this.realCache.clear();
    this.realCache.set(path, r);
    return r;
  }

  private async doScan(s: Scope): Promise<void> {
    const now = this.now();
    if (!s.info || s.infoStale || now - s.infoAt > INFO_MS) {
      const info = this.resolver ? await this.resolver(s.root) : null;
      if (info) {
        s.info = info;
        s.infoAt = now;
        s.infoStale = false;
        s.error = null;
        this.realCache.clear();
      } else if (!s.info) {
        s.scannedAt = now;
        s.error = tr("No se pudo leer los worktrees del repositorio (¿es un repo git?).");
        return;
      } else s.infoStale = false; // git failed this time: keep the list we have
    }
    await this.procs.refresh(now);
    const info = s.info!;
    const sigNow = infoSig(info);
    if (sigNow !== s.sig) {
      if (s.sig) this.reattribute(s); // the worktree list changed: who owns what may have changed with it
      s.sig = sigNow;
    }
    s.wts = await Promise.all(info.worktrees.map(async (wt) => ({ wt, lex: resolve(wt.path), real: await this.real(resolve(wt.path)) })));

    // Candidate project folders: one readdir of the projects directory, then the folders whose (lossy) name starts with the name of a
    // worktree path. That is every folder a session started in the worktree root or any sub-folder of it can live in, with no walk of
    // the filesystem. A name match proves nothing (sibling repos and look-alike names match too): the cwd inside the transcript decides.
    let folders: string[] = [];
    try {
      folders = await readdir(this.base);
    } catch {
      /* no projects directory yet */
    }
    const exactOf = new Map<string, Set<string>>();
    const wanted = new Set<string>();
    for (const w of s.wts) for (const p of new Set([w.lex, w.real])) {
      const enc = encodeCwd(p);
      for (const f of folders) {
        if (f === enc) (exactOf.get(f) ?? exactOf.set(f, new Set()).get(f)!).add(w.wt.id);
        if (f === enc || f.startsWith(`${enc}-`)) wanted.add(f);
      }
    }
    const byId = new Map(info.worktrees.map((w) => [w.id, w]));
    const present = new Set<string>();
    for (const folder of wanted) {
      const dir = join(this.base, folder);
      let names: string[] = [];
      try {
        names = await readdir(dir);
      } catch {
        continue;
      }
      const exact = exactOf.get(folder);
      const exactWt = exact && exact.size === 1 ? byId.get([...exact][0]) ?? null : null;
      for (const name of names) {
        if (!name.endsWith(".jsonl")) continue;
        const id = name.slice(0, -".jsonl".length);
        if (!SESSION_ID.test(id)) continue;
        const ek = `${folder}|${id}`;
        if (s.excluded.has(ek)) continue;
        present.add(ek);
        let e = s.sessions.get(ek);
        if (!e) {
          if (now < (s.cold.get(ek) ?? 0)) continue;
          if (!(await this.fresh(dir, id, now))) {
            s.cold.set(ek, now + COLD_MS);
            continue;
          }
          const first = await peekCwd(join(dir, name));
          let wt: WorktreeRef | null = exactWt;
          let note: string | null = exactWt ? tr("carpeta de proyecto donde se encontró") : null;
          if (first) {
            const o = await this.ownerOf(s, first);
            if (!o.keep) {
              s.excluded.add(ek); // started somewhere that is not this repo (a look-alike folder name)
              present.delete(ek);
              continue;
            }
            wt = o.wt;
            note = o.wt ? null : WHY[o.why] ? tr(WHY[o.why]) : null;
          }
          e = { id, wt, dir, note, checkedCwd: "", procSig: "", main: this.file(join(dir, name)), subs: new Map(), attributed: Boolean(first), seenInDir: true, sig: "", view: null, dirty: true };
          s.sessions.set(ek, e);
        }
        e.seenInDir = true;
        await this.refresh(s, ek, e, now);
      }
    }
    // A tracked session whose file is no longer listed: its source is missing (it is kept, marked, until it ages out).
    for (const e of s.sessions.values()) if (!present.has(`${e.dir.slice(this.base.length + 1)}|${e.id}`)) {
      e.seenInDir = false;
      if (e.main.availability !== "missing") e.dirty = true;
      e.main.availability = "missing";
      for (const sub of e.subs.values()) sub.availability = "missing";
    }
    // Worktrees that git stopped listing: drop their sessions.
    const wtIds = new Set(info.worktrees.map((w) => w.id));
    const removed: string[] = s.pendingRemoved.splice(0);
    const upserts: ObservedSession[] = [];
    for (const [ek, e] of s.sessions) {
      if (e.wt && !wtIds.has(e.wt.id)) {
        s.sessions.delete(ek);
        if (e.view) removed.push(e.view.key);
        continue;
      }
      const lastActive = Math.max(e.main.acc.last, e.main.mtimeMs, ...[...e.subs.values()].map((x) => Math.max(x.acc.last, x.mtimeMs)));
      if (now - lastActive > this.windowMs + COLD_MS) {
        s.sessions.delete(ek); // aged out: release the accumulator and the tailers
        s.cold.set(ek, now + COLD_MS);
        if (e.view) removed.push(e.view.key);
        continue;
      }
      const pe = this.procs.evidence(e.id);
      const ps = `${pe.presence}|${pe.pid}|${pe.reportedStatus}`;
      if (ps !== e.procSig) {
        e.procSig = ps;
        e.dirty = true;
      }
      // A session is rebuilt when something it depends on changed, or while one of its agents is "running" (that state ages with time).
      if (!e.dirty && e.view && !e.view.agents.some((a) => a.state === "running")) continue;
      e.dirty = false;
      const view = buildSession({
        repoId: info.repoId,
        worktree: e.wt ? { id: e.wt.id, path: e.wt.path } : null,
        worktreeNote: e.note,
        sessionId: e.id,
        main: this.input(e.main),
        subs: [...e.subs.values()].map((x): SubInput => ({ ...this.input(x), id: x.id, meta: x.meta })),
        stopAt: this.stops.at(sessionKey(info.repoId, e.wt?.id ?? null, e.id)),
        process: pe,
        detected: (id, at) => this.detectedAt(s, id, at, now),
        attention: this.attn,
        now,
      });
      const sig = JSON.stringify(view);
      if (sig !== e.sig) {
        if (e.view && e.view.key !== view.key) removed.push(e.view.key); // its worktree became known: the identity changed
        e.sig = sig;
        e.view = view;
        upserts.push(view);
      }
    }
    s.scannedAt = now;
    if (upserts.length > 0 || removed.length > 0) {
      const base = s.seq;
      s.seq += 1;
      this.emit(s, { type: "delta", root: s.root, seq: s.seq, base, upserts, removed });
    }
  }

  /** When Mate first saw a request for attention pending: this run of the app (after a restart it starts again, from the event time at the earliest). */
  private detectedAt(s: Scope, id: string, eventAt: number, now: number): number {
    let t = s.detected.get(id);
    if (t === undefined) {
      t = Math.max(now, eventAt);
      s.detected.set(id, t);
      if (s.detected.size > 500) s.detected.delete(s.detected.keys().next().value as string);
    }
    return t;
  }

  /** The worktree list changed: what was decided about who owns a folder may no longer hold. */
  private reattribute(s: Scope): void {
    s.owners.clear();
    s.excluded.clear();
    for (const e of s.sessions.values()) {
      e.attributed = false;
      e.checkedCwd = "";
      e.dirty = true;
    }
  }

  private file(path: string): FileEntry {
    return { path, tail: null, acc: newAcc(), availability: "available", lastReadMs: 0, mtimeMs: 0, partial: false };
  }

  private input(f: FileEntry): FileInput {
    return { acc: f.acc, availability: f.availability, lastReadMs: f.lastReadMs, mtimeMs: f.mtimeMs, partial: f.partial };
  }

  /** Is there recent activity in this session or any of its subagents? Cheap: a stat or two. */
  private async fresh(dir: string, id: string, now: number): Promise<boolean> {
    try {
      if (now - (await stat(join(dir, `${id}.jsonl`))).mtimeMs <= this.windowMs) return true;
    } catch {
      return false;
    }
    try {
      const sub = join(dir, id, "subagents");
      for (const n of await readdir(sub)) {
        if (!n.endsWith(".jsonl")) continue;
        try {
          if (now - (await stat(join(sub, n))).mtimeMs <= this.windowMs) return true;
        } catch {
          /* vanished */
        }
      }
    } catch {
      /* no subagents */
    }
    return false;
  }

  /** Reads what a file gained since last time and folds it into its accumulator. Returns true if anything changed. */
  private async follow(f: FileEntry, now: number): Promise<boolean> {
    const r = await tailRead(f.path, f.tail);
    if (r.kind === "gone") {
      const was = f.availability;
      f.availability = "missing";
      return was !== "missing";
    }
    if (r.kind === "unreadable") {
      const was = f.availability;
      f.availability = "unreadable";
      return was !== "unreadable";
    }
    const back = f.availability !== "available";
    if (r.reset) {
      f.acc = newAcc(); // truncated or replaced: what was folded no longer describes the file
      f.partial = false;
    }
    f.availability = "available";
    f.mtimeMs = r.mtimeMs;
    f.tail = r.state;
    if (r.partial) f.partial = true;
    if (!r.changed && !back && !r.reset) return false;
    let n = 0;
    if (r.gapAfter === 0) markGap(f.acc);
    for (const line of r.lines) {
      if (r.gapAfter !== null && r.gapAfter > 0 && n === r.gapAfter) markGap(f.acc); // the head of a long file ends here; the tail starts after a jump
      try {
        applyLine(f.acc, JSON.parse(line));
      } catch {
        /* a line that is not JSON: skipped */
      }
      if (++n % YIELD_EVERY === 0) await yieldNow();
    }
    if (r.gapAfter !== null && r.gapAfter > 0 && r.gapAfter >= r.lines.length) markGap(f.acc);
    f.lastReadMs = now;
    return true;
  }

  private async refresh(s: Scope, ek: string, e: SessionEntry, now: number): Promise<void> {
    if (await this.follow(e.main, now)) e.dirty = true;
    const first = e.main.acc.firstCwd;
    if (first && !e.attributed) {
      // The project folder name is lossy: trust the folder the transcript says it started in, and only the worktree that owns it.
      const o = await this.ownerOf(s, first);
      if (!o.keep) {
        s.sessions.delete(ek);
        s.excluded.add(ek);
        if (e.view) s.pendingRemoved.push(e.view.key);
        return;
      }
      e.wt = o.wt;
      e.note = o.wt ? null : WHY[o.why] ? tr(WHY[o.why]) : null;
      e.attributed = true;
      e.dirty = true;
    }
    const cur = e.main.acc.cwd;
    if (e.attributed && e.wt && cur && cur !== e.checkedCwd) {
      // A session can `cd`: it keeps the worktree it started in, but says so when it is no longer inside it.
      e.checkedCwd = cur;
      const o = cur === first ? null : await this.ownerOf(s, cur);
      const note = o && o.wt?.id !== e.wt.id ? tr("El cwd inicial estaba en este worktree; el cwd actual ya no está en él (la sesión cambió de carpeta).") : null;
      if (note !== e.note) {
        e.note = note;
        e.dirty = true;
      }
    }
    const subDir = join(e.dir, e.id, "subagents");
    let names: string[] = [];
    try {
      names = await readdir(subDir);
    } catch {
      /* none */
    }
    const ids = new Set<string>();
    for (const n of names) if (n.endsWith(".jsonl")) ids.add(n.slice(0, -".jsonl".length));
    for (const id of ids) {
      const path = join(subDir, `${id}.jsonl`);
      let sub = e.subs.get(id);
      if (!sub) {
        let mt = 0;
        try {
          mt = (await stat(path)).mtimeMs;
        } catch {
          continue;
        }
        if (now - mt > this.windowMs) continue; // an old agent of a recent session is not followed
        sub = { ...this.file(path), id: id.replace(/^agent-/, ""), metaPath: join(subDir, `${id}.meta.json`), metaMtime: -1, meta: {} };
        e.subs.set(id, sub);
        e.dirty = true;
      }
      try {
        const mm = (await stat(sub.metaPath)).mtimeMs;
        if (mm !== sub.metaMtime) {
          sub.meta = JSON.parse(await readFile(sub.metaPath, "utf8"));
          sub.metaMtime = mm;
          sub.lastReadMs = now;
          e.dirty = true;
        }
      } catch {
        /* no meta yet (or being written): its type and parent stay unknown until it appears */
      }
      if (await this.follow(sub, now)) e.dirty = true;
    }
    for (const [id, sub] of e.subs) {
      if (!ids.has(id)) {
        if (sub.availability !== "missing") e.dirty = true;
        sub.availability = "missing";
        if (now - Math.max(sub.acc.last, sub.mtimeMs) > this.windowMs) e.subs.delete(id);
      } else if (now - Math.max(sub.acc.last, sub.mtimeMs) > this.windowMs) {
        e.subs.delete(id); // aged out of the window: released
        e.dirty = true;
      }
    }
  }

  /**
   * Who owns a folder. The deepest worktree whose path is the folder or contains it, compared as written and as resolved (symlinks),
   * with a path boundary (`/a/repo` does not own `/a/repo-2`). Not owned by anyone: `keep: false` (another repo). Contained in a
   * worktree but below a nested repository (a `.git` on the way), or equally contained in two worktrees: kept, owner unknown.
   */
  private async ownerOf(s: Scope, cwd: string): Promise<{ wt: WorktreeRef | null; keep: boolean; why: string }> {
    const hit = s.owners.get(cwd);
    if (hit) return { ...hit, keep: hit.why !== "outside" };
    const put = (wt: WorktreeRef | null, why: string) => {
      if (s.owners.size > 500) s.owners.clear();
      s.owners.set(cwd, { wt, why });
      return { wt, keep: why !== "outside", why };
    };
    const lex = resolve(cwd);
    const real = await this.real(lex);
    const hits = s.wts
      .map((w) => ({ w, byReal: isInside(real, w.real), byLex: isInside(lex, w.lex) }))
      .filter((h) => h.byReal || h.byLex)
      .map((h) => ({ ...h, len: Math.max(h.byReal ? h.w.real.length : 0, h.byLex ? h.w.lex.length : 0) }))
      .sort((a, b) => b.len - a.len);
    if (hits.length === 0) return put(null, "outside");
    if (hits.length > 1 && hits[0].len === hits[1].len && hits[0].w.wt.id !== hits[1].w.wt.id) return put(null, "ambiguous");
    const top = hits[0];
    const [from, to] = top.byReal ? [top.w.real, real] : [top.w.lex, lex];
    let cur = from;
    for (const seg of relative(from, to).split(sep).filter(Boolean)) {
      cur = join(cur, seg);
      if (await exists(join(cur, ".git"))) return put(null, "nested");
    }
    return put(top.w.wt, "ok");
  }
}
