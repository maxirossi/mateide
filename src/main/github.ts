import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { githubRepo, parseAccounts, pickAccount, type Access, type GhAccounts } from "./ghAccount.ts";
import { app, BrowserWindow, Notification } from "electron";
import type { GithubEvent, GithubState, PrChecks, PrDecision, PrDetailResult, PrFileDiffResult, PrInfo } from "../shared";
import { t } from "../i18n/index.ts";

// Watches the user's pull requests through the `gh` CLI: every POLL_MS, in the main process, one GraphQL call per account in
// use. Each window is shown the account its repository belongs to (see ghAccount.ts); that account's token is handed to `gh`
// for that call only, so the active account of the terminal is never switched. `gh` owns the login. What changed since the last poll becomes an event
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

function gh(args: string[], timeout: number = TIMEOUT_MS, token: string | null = null): Promise<{ ok: true; out: string; all: string } | { ok: false; missing: boolean; message: string; all: string }> {
  return new Promise((resolve) => {
    const env = { ...process.env, GH_PROMPT_DISABLED: "1", GH_PAGER: "cat", NO_COLOR: "1", ...(token && { GH_TOKEN: token }) };
    const child = execFile("gh", args, { encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024, env }, (error, stdout, stderr) => {
      const all = `${stdout}\n${stderr}`; // `auth status` uses one stream or the other depending on the version
      if (!error) return resolve({ ok: true, out: String(stdout), all });
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      resolve({ ok: false, missing, all, message: missing ? t("gh no está instalado") : String(stderr || error.message).trim().slice(0, 400) });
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
const seenPath = (login: string) => join(app.getPath("userData"), `github-seen-${login.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
function readSeen(login: string): Seen | null {
  try {
    const v = JSON.parse(readFileSync(seenPath(login), "utf8"));
    return v && typeof v === "object" && v.mine ? { mine: v.mine, review: v.review ?? [], merged: v.merged ?? [] } : null;
  } catch {
    return null;
  }
}
function writeSeen(login: string, seen: Seen): void {
  try {
    writeFileSync(seenPath(login), JSON.stringify(seen));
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

function announce(ev: GithubEvent, targets: BrowserWindow[]): void {
  for (const w of targets) w.webContents.send("gh:event", ev);
  // A toast is invisible when the app is in the background: a system notification covers that case.
  if (!BrowserWindow.getAllWindows().some((w) => !w.isDestroyed() && w.isFocused()) && Notification.isSupported()) {
    const n = new Notification({ title: t(TITLE[ev.kind]), body: `${ev.pr.repo}#${ev.pr.number} · ${ev.pr.title}` });
    n.on("click", () => targets[0]?.show());
    n.show();
  }
}

// ---- which account each window looks at ----
let repoOfWindow: (windowId: number) => string | undefined = () => undefined;
/** Per repository folder; forgotten on a manual refresh. */
const accountOfRepo = new Map<string, string>();
const accountOfWindow = new Map<number, string>();
const states = new Map<string, GithubState>(); // per login
/** What every window sees when there is no usable session at all. */
let noSession: GithubState | null = null;

const stateOf = (windowId: number): GithubState => noSession ?? states.get(accountOfWindow.get(windowId) ?? "") ?? empty("ok");

async function tokenOf(login: string): Promise<string | null> {
  const res = await gh(["auth", "token", "--hostname", "github.com", "--user", login]);
  return res.ok ? res.out.trim() || null : null;
}

const originUrl = (root: string) =>
  new Promise<string>((resolve) => execFile("git", ["-C", root, "remote", "get-url", "origin"], { encoding: "utf8", timeout: TIMEOUT_MS }, (error, stdout) => resolve(error ? "" : String(stdout))));

async function accountFor(root: string | undefined, accounts: GhAccounts): Promise<string | null> {
  if (!root) return accounts.active;
  const known = accountOfRepo.get(root);
  if (known && accounts.logins.includes(known)) return known;
  const repo = githubRepo(await originUrl(root));
  const picked = await pickAccount(accounts, repo?.owner ?? null, async (login): Promise<Access> => {
    const token = await tokenOf(login);
    if (!token || !repo) return "none";
    const res = await gh(["api", `repos/${repo.owner}/${repo.name}`, "--jq", ".permissions.push"], TIMEOUT_MS, token);
    return !res.ok ? "none" : res.out.trim() === "true" ? "push" : "read";
  });
  if (picked.login && picked.sure) accountOfRepo.set(root, picked.login);
  return picked.login;
}

/** The token for an action of one window: it never falls back to another identity. */
async function windowToken(windowId: number): Promise<{ ok: true; token: string | null } | { ok: false; message: string }> {
  const login = accountOfWindow.get(windowId);
  if (!login) return { ok: false, message: t("Todavía no se sabe con qué cuenta de GitHub trabajar. Actualizá la sección GitHub.") };
  const token = await tokenOf(login);
  return token ? { ok: true, token } : { ok: false, message: t("No se pudo usar la sesión de gh de {login}.", { login }) };
}

async function pollAccount(login: string, targets: BrowserWindow[]): Promise<GithubState> {
  const before = states.get(login) ?? empty("ok");
  const token = await tokenOf(login);
  // Without its token the call would go out as whoever is active: better to say it failed.
  const res = token ? await gh(["api", "graphql", "-f", `query=${QUERY}`], TIMEOUT_MS, token) : null;
  // Keep the last good data on screen; only say that the refresh failed.
  const failed = (error: string): GithubState => ({ ...before, ...base(), login, status: "error", error, fetchedAt: Date.now() });
  if (!res) return failed(t("No se pudo usar la sesión de gh de {login}.", { login }));
  if (!res.ok) return failed(res.message);
  try {
    const data = JSON.parse(res.out)?.data;
    const mine = list(data?.viewer?.mine?.nodes);
    const review = list(data?.review?.nodes).filter((p) => p.author !== data?.viewer?.login);
    const merged = list(data?.merged?.nodes);
    const { events, seen } = diff(readSeen(login), mine, review, merged);
    writeSeen(login, seen);
    events.forEach((ev) => announce(ev, targets));
    return { ...base(), status: "ok", login: String(data?.viewer?.login ?? login), mine, review, merged, fetchedAt: Date.now(), error: null };
  } catch {
    return failed(t("Respuesta inesperada de GitHub."));
  }
}

async function poll(): Promise<void> {
  const windows = () => BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
  const auth = await gh(["auth", "status", "--hostname", "github.com"]);
  // It fails when any one session is broken, so a failure can still carry usable accounts.
  const accounts = parseAccounts(auth.all);
  if (!accounts.logins.length) {
    noSession = !auth.ok && auth.missing ? empty("missing") : empty("unauthenticated", auth.ok ? null : auth.message);
    for (const w of windows()) w.webContents.send("gh:state", noSession);
    return;
  }
  noSession = null;
  const byLogin = new Map<string, BrowserWindow[]>();
  for (const w of windows()) {
    const login = await accountFor(repoOfWindow(w.webContents.id), accounts);
    if (!login || w.isDestroyed()) continue;
    accountOfWindow.set(w.webContents.id, login);
    byLogin.set(login, [...(byLogin.get(login) ?? []), w]);
  }
  for (const [login, targets] of byLogin) {
    const state = await pollAccount(login, targets);
    states.set(login, state);
    for (const w of targets) if (!w.isDestroyed()) w.webContents.send("gh:state", state);
  }
}

let timer: ReturnType<typeof setTimeout> | null = null;
let queue: Promise<void> = Promise.resolve();
let pending: Promise<void> | null = null;

/** One poll at a time. A call made during a poll gets the next one, so a repository opened meanwhile is not missed. */
export function refreshGithub(): Promise<void> {
  if (pending) return pending;
  const next = queue.then(() => {
    pending = null;
    return poll();
  });
  pending = next;
  queue = next.catch(() => {});
  return next;
}

/** The Refresh button: the choice of account is made again, in case the remote or the sessions changed. */
export async function reloadGithub(windowId: number): Promise<GithubState> {
  accountOfRepo.clear();
  await refreshGithub();
  return stateOf(windowId);
}

export function githubState(windowId: number): GithubState {
  if (!accountOfWindow.has(windowId)) void refreshGithub(); // a new window: do not leave it empty until the next tick
  return stateOf(windowId);
}

export function startGithubWatcher(repoOf: (windowId: number) => string | undefined): void {
  repoOfWindow = repoOf;
  const tick = async () => {
    if (BrowserWindow.getAllWindows().length > 0) await refreshGithub().catch(() => {}); // nothing to show with no window
    const failing = !!noSession || (states.size > 0 && [...states.values()].every((s) => s.status === "error"));
    timer = setTimeout(() => void tick(), failing ? SLOW_POLL_MS : POLL_MS);
  };
  void tick();
}

export function stopGithubWatcher(): void {
  if (timer) clearTimeout(timer);
  timer = null;
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** What a PR changes, read through gh (any repo the account can see, not only the opened one). */
export async function prDetail(windowId: number, repo: string, number: number): Promise<PrDetailResult> {
  if (!REPO_RE.test(repo) || !Number.isInteger(number) || number <= 0) return { ok: false, message: t("PR inválido.") };
  const as = await windowToken(windowId);
  if (!as.ok) return as;
  const res = await gh(["pr", "view", String(number), "-R", repo, "--json", "title,body,author,baseRefName,headRefName,additions,deletions,changedFiles,files"], TIMEOUT_MS, as.token);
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

/** Approves a PR with the account of the window's repository. The caller must have asked the user to confirm. */
export async function approvePr(windowId: number, repo: string, number: number): Promise<{ ok: boolean; message: string }> {
  if (!REPO_RE.test(repo) || !Number.isInteger(number) || number <= 0) return { ok: false, message: t("PR inválido.") };
  const as = await windowToken(windowId);
  if (!as.ok) return as;
  const res = await gh(["pr", "review", String(number), "-R", repo, "--approve"], TIMEOUT_MS, as.token);
  return res.ok ? { ok: true, message: t("PR aprobado en GitHub.") } : { ok: false, message: res.message };
}

/** Squash-merges a PR with the account of the window's repository (the usual way of this team). The caller must have asked the user to confirm. */
export async function mergePr(windowId: number, repo: string, number: number): Promise<{ ok: boolean; message: string }> {
  if (!REPO_RE.test(repo) || !Number.isInteger(number) || number <= 0) return { ok: false, message: t("PR inválido.") };
  const as = await windowToken(windowId);
  if (!as.ok) return as;
  const res = await gh(["pr", "merge", String(number), "-R", repo, "--squash"], 120_000, as.token);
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
export async function prFileDiff(windowId: number, repo: string, number: number, path: string): Promise<PrFileDiffResult> {
  if (!REPO_RE.test(repo) || !Number.isInteger(number) || number <= 0) return { ok: false, message: t("PR inválido.") };
  const as = await windowToken(windowId);
  if (!as.ok) return as;
  const key = `${accountOfWindow.get(windowId)} ${repo}#${number}`;
  let entry = diffCache.get(key);
  if (!entry || Date.now() - entry.at > DIFF_TTL_MS) {
    const res = await gh(["pr", "diff", String(number), "-R", repo], 90_000, as.token);
    if (!res.ok) return { ok: false, message: res.message };
    entry = { at: Date.now(), files: splitDiff(res.out) };
    diffCache.set(key, entry);
    if (diffCache.size > 20) diffCache.delete(diffCache.keys().next().value as string);
  }
  const patch = entry.files.get(path);
  if (patch === undefined) return { ok: false, message: t("GitHub no devolvió el diff de este archivo (puede ser muy grande o binario).") };
  return { ok: true, patch: patch.slice(0, MAX_PATCH), truncated: patch.length > MAX_PATCH };
}
