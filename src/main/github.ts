import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app, BrowserWindow, Notification } from "electron";
import type { GithubEvent, GithubState, PrChecks, PrDecision, PrDetailResult, PrFileDiffResult, PrInfo } from "../shared";
import { t } from "../i18n/index.ts";

// Watches the user's pull requests through the `gh` CLI: one GraphQL call every POLL_MS, in the main process, whatever the
// number of windows. The token never reaches the app: `gh` owns the login. What changed since the last poll becomes an event
// (toast in the windows, a system notification when none is focused). The last seen state is kept on disk so an approval
// that happened while the app was closed is still announced on the next start.

const POLL_MS = 60_000;
const SLOW_POLL_MS = 5 * 60_000; // after an error (offline, rate limit): do not hammer
const TIMEOUT_MS = 30_000;

const QUERY = `
fragment PR on PullRequest {
  id number title url isDraft state updatedAt reviewDecision
  repository { nameWithOwner }
  author { login }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
}
query {
  viewer {
    login
    mine: pullRequests(states: OPEN, first: 50, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { ...PR } }
  }
  review: search(query: "is:pr is:open review-requested:@me archived:false", type: ISSUE, first: 50) { nodes { ...PR } }
  merged: search(query: "is:pr is:merged author:@me sort:updated-desc", type: ISSUE, first: 10) { nodes { ...PR } }
}`;

function distro(): string {
  if (process.platform !== "linux") return "";
  try {
    const text = readFileSync("/etc/os-release", "utf8");
    const id = /^ID=(.*)$/m.exec(text)?.[1]?.replace(/"/g, "") ?? "";
    const like = /^ID_LIKE=(.*)$/m.exec(text)?.[1]?.replace(/"/g, "") ?? "";
    return `${id} ${like}`.trim();
  } catch {
    return "";
  }
}

const base = (): Pick<GithubState, "platform" | "distro"> => ({ platform: process.platform, distro: distro() });
const empty = (status: GithubState["status"], error: string | null = null): GithubState => ({ ...base(), status, login: null, mine: [], review: [], merged: [], fetchedAt: Date.now(), error });

function gh(args: string[], timeout: number = TIMEOUT_MS): Promise<{ ok: true; out: string } | { ok: false; missing: boolean; message: string }> {
  return new Promise((resolve) => {
    const child = execFile("gh", args, { encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_PAGER: "cat", NO_COLOR: "1" } }, (error, stdout, stderr) => {
      if (!error) return resolve({ ok: true, out: String(stdout) });
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      resolve({ ok: false, missing, message: missing ? t("gh no está instalado") : String(stderr || error.message).trim().slice(0, 400) });
    });
    child.stdin?.end(); // gh must never sit waiting for an answer nobody can type
  });
}

type Raw = {
  id?: string;
  number?: number;
  title?: string;
  url?: string;
  isDraft?: boolean;
  state?: string;
  updatedAt?: string;
  reviewDecision?: string | null;
  repository?: { nameWithOwner?: string };
  author?: { login?: string } | null;
  commits?: { nodes?: { commit?: { statusCheckRollup?: { state?: string } | null } }[] };
};

function toPr(n: Raw): PrInfo | null {
  if (!n || !n.id || typeof n.number !== "number" || !n.url) return null;
  const decision = ["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"].includes(n.reviewDecision ?? "") ? (n.reviewDecision as PrDecision) : null;
  const rollup = n.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null;
  return {
    id: n.id,
    number: n.number,
    title: n.title ?? "",
    url: n.url,
    repo: n.repository?.nameWithOwner ?? "",
    author: n.author?.login ?? "",
    isDraft: !!n.isDraft,
    state: n.state === "MERGED" ? "MERGED" : n.state === "CLOSED" ? "CLOSED" : "OPEN",
    decision,
    checks: ["SUCCESS", "FAILURE", "ERROR", "PENDING", "EXPECTED"].includes(rollup ?? "") ? (rollup as PrChecks) : null,
    updatedAt: n.updatedAt ?? "",
  };
}

const list = (nodes: unknown): PrInfo[] => (Array.isArray(nodes) ? nodes.map((n) => toPr(n as Raw)).filter((p): p is PrInfo => !!p) : []);

// ---- what was seen last time (on disk) ----
interface Seen {
  /** Per own open PR: the decision and checks last announced. */
  mine: Record<string, { decision: PrDecision; checks: PrChecks }>;
  /** Review requests and merges already announced. */
  review: string[];
  merged: string[];
}
const seenPath = () => join(app.getPath("userData"), "github-seen.json");
function readSeen(): Seen | null {
  try {
    const v = JSON.parse(readFileSync(seenPath(), "utf8"));
    return v && typeof v === "object" && v.mine ? { mine: v.mine, review: v.review ?? [], merged: v.merged ?? [] } : null;
  } catch {
    return null;
  }
}
function writeSeen(seen: Seen): void {
  try {
    writeFileSync(seenPath(), JSON.stringify(seen));
  } catch {
    /* worst case a notification repeats */
  }
}

/** Pure: which events a new poll produces against what was seen. The very first run (no `prev`) only seeds, it never announces. */
export function diff(prev: Seen | null, mine: PrInfo[], review: PrInfo[], merged: PrInfo[]): { events: GithubEvent[]; seen: Seen } {
  const seen: Seen = {
    mine: Object.fromEntries(mine.map((p) => [p.id, { decision: p.decision, checks: p.checks }])),
    review: review.map((p) => p.id),
    merged: [...new Set([...(prev?.merged ?? []), ...merged.map((p) => p.id)])].slice(-200),
  };
  if (!prev) return { events: [], seen };
  const events: GithubEvent[] = [];
  for (const p of mine) {
    const before = prev.mine[p.id];
    if (!before) continue;
    if (p.decision === "APPROVED" && before.decision !== "APPROVED") events.push({ kind: "approved", pr: p });
    else if (p.decision === "CHANGES_REQUESTED" && before.decision !== "CHANGES_REQUESTED") events.push({ kind: "changes", pr: p });
    const bad = (c: PrChecks) => c === "FAILURE" || c === "ERROR";
    if (bad(p.checks) && !bad(before.checks)) events.push({ kind: "checks-failed", pr: p });
  }
  for (const p of merged) if (prev.mine[p.id] && !prev.merged.includes(p.id)) events.push({ kind: "merged", pr: p });
  for (const p of review) if (!prev.review.includes(p.id)) events.push({ kind: "review-requested", pr: p });
  return { events, seen };
}

const TITLE: Record<GithubEvent["kind"], string> = {
  approved: "PR aprobado",
  changes: "Pidieron cambios en tu PR",
  merged: "PR mergeado",
  "checks-failed": "Falló un check de tu PR",
  "review-requested": "Te pidieron revisar un PR",
};

function announce(ev: GithubEvent): void {
  const windows = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
  for (const w of windows) w.webContents.send("gh:event", ev);
  // A toast is invisible when the app is in the background: a system notification covers that case.
  if (!windows.some((w) => w.isFocused()) && Notification.isSupported()) {
    const n = new Notification({ title: t(TITLE[ev.kind]), body: `${ev.pr.repo}#${ev.pr.number} · ${ev.pr.title}` });
    n.on("click", () => windows[0]?.show());
    n.show();
  }
}

let state: GithubState = empty("ok");
let timer: ReturnType<typeof setTimeout> | null = null;
let running: Promise<GithubState> | null = null;
let hasData = false;

function broadcast(): void {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send("gh:state", state);
}

async function poll(): Promise<GithubState> {
  const auth = await gh(["auth", "status", "--hostname", "github.com"]);
  if (!auth.ok) {
    state = auth.missing ? empty("missing") : empty("unauthenticated", auth.message);
    return state;
  }
  const res = await gh(["api", "graphql", "-f", `query=${QUERY}`]);
  if (!res.ok) {
    // Keep the last good data on screen; only say that the refresh failed.
    state = { ...state, ...base(), status: "error", error: res.message, fetchedAt: Date.now() };
    return state;
  }
  try {
    const data = JSON.parse(res.out)?.data;
    const mine = list(data?.viewer?.mine?.nodes);
    const review = list(data?.review?.nodes).filter((p) => p.author !== data?.viewer?.login);
    const merged = list(data?.merged?.nodes);
    const { events, seen } = diff(readSeen(), mine, review, merged);
    writeSeen(seen);
    state = { ...base(), status: "ok", login: String(data?.viewer?.login ?? ""), mine, review, merged, fetchedAt: Date.now(), error: null };
    hasData = true;
    events.forEach(announce);
  } catch {
    state = { ...state, ...base(), status: "error", error: t("Respuesta inesperada de GitHub."), fetchedAt: Date.now() };
  }
  return state;
}

/** One poll at a time; the result goes to every window. */
export function refreshGithub(): Promise<GithubState> {
  if (running) return running;
  running = poll()
    .then((s) => {
      broadcast();
      return s;
    })
    .finally(() => {
      running = null;
    });
  return running;
}

export const githubState = (): GithubState => state;

export function startGithubWatcher(): void {
  const tick = async () => {
    if (BrowserWindow.getAllWindows().length > 0) await refreshGithub(); // nothing to show with no window
    const slow = state.status === "error" || state.status === "unauthenticated" || state.status === "missing";
    timer = setTimeout(() => void tick(), slow && !hasData ? SLOW_POLL_MS : state.status === "error" ? SLOW_POLL_MS : POLL_MS);
  };
  void tick();
}

export function stopGithubWatcher(): void {
  if (timer) clearTimeout(timer);
  timer = null;
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** What a PR changes, read through gh (any repo the account can see, not only the opened one). */
export async function prDetail(repo: string, number: number): Promise<PrDetailResult> {
  if (!REPO_RE.test(repo) || !Number.isInteger(number) || number <= 0) return { ok: false, message: t("PR inválido.") };
  const res = await gh(["pr", "view", String(number), "-R", repo, "--json", "title,body,author,baseRefName,headRefName,additions,deletions,changedFiles,files"]);
  if (!res.ok) return { ok: false, message: res.message };
  try {
    const d = JSON.parse(res.out) as { title?: string; body?: string; author?: { login?: string }; baseRefName?: string; headRefName?: string; additions?: number; deletions?: number; changedFiles?: number; files?: { path?: string; additions?: number; deletions?: number }[] };
    const files = (d.files ?? []).map((f) => ({ path: String(f.path ?? ""), additions: Number(f.additions ?? 0), deletions: Number(f.deletions ?? 0) })).filter((f) => f.path);
    const changedFiles = Number(d.changedFiles ?? files.length);
    return { ok: true, detail: { title: String(d.title ?? ""), body: String(d.body ?? ""), author: String(d.author?.login ?? ""), base: String(d.baseRefName ?? ""), head: String(d.headRefName ?? ""), additions: Number(d.additions ?? 0), deletions: Number(d.deletions ?? 0), changedFiles, files, truncated: changedFiles > files.length } };
  } catch {
    return { ok: false, message: t("Respuesta inesperada de GitHub.") };
  }
}

/** Approves a PR with the account gh is logged in with. The caller must have asked the user to confirm. */
export async function approvePr(repo: string, number: number): Promise<{ ok: boolean; message: string }> {
  if (!REPO_RE.test(repo) || !Number.isInteger(number) || number <= 0) return { ok: false, message: t("PR inválido.") };
  const res = await gh(["pr", "review", String(number), "-R", repo, "--approve"]);
  return res.ok ? { ok: true, message: t("PR aprobado en GitHub.") } : { ok: false, message: res.message };
}

/** Squash-merges a PR with the account gh is logged in with (the usual way of this team). The caller must have asked the user to confirm. */
export async function mergePr(repo: string, number: number): Promise<{ ok: boolean; message: string }> {
  if (!REPO_RE.test(repo) || !Number.isInteger(number) || number <= 0) return { ok: false, message: t("PR inválido.") };
  const res = await gh(["pr", "merge", String(number), "-R", repo, "--squash"], 120_000);
  return res.ok ? { ok: true, message: t("PR mergeado (squash).") } : { ok: false, message: res.message };
}

// The whole diff of a PR is fetched once and split by file: opening several files of the same PR costs a single gh call.
const DIFF_TTL_MS = 2 * 60_000;
const MAX_PATCH = 300_000;
const diffCache = new Map<string, { at: number; files: Map<string, string> }>();

function splitDiff(text: string): Map<string, string> {
  const files = new Map<string, string>();
  const parts = text.split(/^(?=diff --git )/m);
  for (const part of parts) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/m.exec(part);
    if (m) files.set(m[2], part);
  }
  return files;
}

/** The unified diff of one file of a PR. */
export async function prFileDiff(repo: string, number: number, path: string): Promise<PrFileDiffResult> {
  if (!REPO_RE.test(repo) || !Number.isInteger(number) || number <= 0) return { ok: false, message: t("PR inválido.") };
  const key = `${repo}#${number}`;
  let entry = diffCache.get(key);
  if (!entry || Date.now() - entry.at > DIFF_TTL_MS) {
    const res = await gh(["pr", "diff", String(number), "-R", repo], 90_000);
    if (!res.ok) return { ok: false, message: res.message };
    entry = { at: Date.now(), files: splitDiff(res.out) };
    diffCache.set(key, entry);
    if (diffCache.size > 20) diffCache.delete(diffCache.keys().next().value as string);
  }
  const patch = entry.files.get(path);
  if (patch === undefined) return { ok: false, message: t("GitHub no devolvió el diff de este archivo (puede ser muy grande o binario).") };
  return { ok: true, patch: patch.slice(0, MAX_PATCH), truncated: patch.length > MAX_PATCH };
}
