import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { MateApi, TermEvent } from "../shared";

// Read before the page renders, so it never paints in the wrong language.
const boot = ipcRenderer.sendSync("app:boot") as { lang: MateApi["initialLang"]; version: string };

const api: MateApi = {
  projectPickParent: () => ipcRenderer.invoke("project:pick-parent"),
  projectModels: () => ipcRenderer.invoke("project:models"),
  projectPreview: (req) => ipcRenderer.invoke("project:preview", req),
  projectCreate: (req, enableAutonomous) => ipcRenderer.invoke("project:create", req, enableAutonomous),
  projectInfo: (root) => ipcRenderer.invoke("project:info", root),
  projectSetAgents: (root, ids) => ipcRenderer.invoke("project:set-agents", root, ids),
  projectCopyAgent: (root, id, target) => ipcRenderer.invoke("project:copy-agent", root, id, target),
  nativeState: (cwd) => ipcRenderer.invoke("native:state", cwd),
  nativeInstall: (cwd) => ipcRenderer.invoke("native:install", cwd),
  billingStatus: (cwd) => ipcRenderer.invoke("billing:status", cwd),
  billingConfirm: (cwd) => ipcRenderer.invoke("billing:confirm", cwd),
  billingRevoke: () => ipcRenderer.invoke("billing:revoke"),
  providersStatus: () => ipcRenderer.invoke("providers:status"),
  providersProject: (path) => ipcRenderer.invoke("providers:project", path),
  providersSave: (path, config) => ipcRenderer.invoke("providers:save", path, config),
  providersAuthorize: (path, provider) => ipcRenderer.invoke("providers:authorize", path, provider),
  providersRevoke: (path, provider) => ipcRenderer.invoke("providers:revoke", path, provider),
  aiEnabled: () => ipcRenderer.invoke("ai:enabled"),
  aiStatus: () => ipcRenderer.invoke("ai:status"),
  aiPickWorkspace: () => ipcRenderer.invoke("ai:pick-workspace"),
  aiStart: (req) => ipcRenderer.invoke("ai:start", req),
  aiPause: (runId) => ipcRenderer.invoke("ai:pause", runId),
  aiResume: (runId) => ipcRenderer.invoke("ai:resume", runId),
  aiCancel: (runId) => ipcRenderer.invoke("ai:cancel", runId),
  aiDecide: (requestId, choice) => ipcRenderer.invoke("ai:decide", requestId, choice),
  aiDetail: (runId) => ipcRenderer.invoke("ai:detail", runId),
  aiRuns: () => ipcRenderer.invoke("ai:runs"),
  aiActive: () => ipcRenderer.invoke("ai:active"),
  aiPermissions: () => ipcRenderer.invoke("ai:permissions"),
  aiRevoke: (id) => ipcRenderer.invoke("ai:revoke", id),
  aiRestore: (runId) => ipcRenderer.invoke("ai:restore", runId),
  aiOpen: (runId) => ipcRenderer.invoke("ai:open", runId),
  onAiEvent: (cb) => {
    const h = (_e: unknown, ev: Parameters<typeof cb>[0]) => cb(ev);
    ipcRenderer.on("ai:event", h);
    return () => ipcRenderer.removeListener("ai:event", h);
  },
  initialLang: boot.lang,
  version: boot.version,
  platform: process.platform,
  setLang: (lang) => ipcRenderer.invoke("lang:set", lang),
  onLangChanged: (cb) => {
    const h = (_e: unknown, lang: Parameters<typeof cb>[0]) => cb(lang);
    ipcRenderer.on("lang:changed", h);
    return () => ipcRenderer.removeListener("lang:changed", h);
  },
  claudeAccount: () => ipcRenderer.invoke("claude:account"),
  pickRepo: () => ipcRenderer.invoke("repo:pick"),
  loadRepo: (root, ref) => ipcRenderer.invoke("repo:load", root, ref ?? null),
  lastRepo: () => ipcRenderer.invoke("repo:last"),
  branches: (root) => ipcRenderer.invoke("repo:branches", root),
  syncBranch: (root, ref) => ipcRenderer.invoke("repo:sync", root, ref),
  checkout: (root, ref) => ipcRenderer.invoke("repo:checkout", root, ref),
  openWorktree: (root, ref) => ipcRenderer.invoke("repo:worktree", root, ref),
  repoStatus: (root, ref) => ipcRenderer.invoke("repo:status", root, ref),
  agents: (root, ref) => ipcRenderer.invoke("repo:agents", root, ref),
  bundledAgents: (root) => ipcRenderer.invoke("repo:bundled-agents", root),
  agentsOffer: (root) => ipcRenderer.invoke("repo:agents-offer", root),
  agentsOfferDismiss: (root) => ipcRenderer.invoke("repo:agents-offer-dismiss", root),
  installAgents: (root, overwrite) => ipcRenderer.invoke("repo:install-agents", root, overwrite === true),
  termCreate: (req) => ipcRenderer.invoke("term:create", req),
  termWrite: (id, data) => ipcRenderer.invoke("term:write", id, data),
  termResize: (id, cols, rows) => ipcRenderer.invoke("term:resize", id, cols, rows),
  termKill: (id) => ipcRenderer.invoke("term:kill", id),
  termReset: () => ipcRenderer.invoke("term:reset"),
  termForeground: (id) => ipcRenderer.invoke("term:foreground", id),
  termScripts: (root) => ipcRenderer.invoke("term:scripts", root),
  onTermEvent: (cb) => {
    const handler = (_e: unknown, ev: TermEvent) => cb(ev);
    ipcRenderer.on("term:event", handler);
    return () => ipcRenderer.removeListener("term:event", handler);
  },
  onMenuAction: (cb) => {
    const handler = (_e: unknown, action: string) => cb(action);
    ipcRenderer.on("app:menu", handler);
    return () => ipcRenderer.removeListener("app:menu", handler);
  },
  githubState: () => ipcRenderer.invoke("gh:state"),
  githubRefresh: () => ipcRenderer.invoke("gh:refresh"),
  githubPrDetail: (repo, number) => ipcRenderer.invoke("gh:pr-detail", repo, number),
  githubPrFileDiff: (repo, number, path) => ipcRenderer.invoke("gh:pr-file-diff", repo, number, path),
  githubPrApprove: (repo, number) => ipcRenderer.invoke("gh:pr-approve", repo, number),
  githubPrMerge: (repo, number) => ipcRenderer.invoke("gh:pr-merge", repo, number),
  onGithubState: (cb) => {
    const h = (_e: unknown, st: Parameters<typeof cb>[0]) => cb(st);
    ipcRenderer.on("gh:state", h);
    return () => ipcRenderer.removeListener("gh:state", h);
  },
  onGithubEvent: (cb) => {
    const h = (_e: unknown, ev: Parameters<typeof cb>[0]) => cb(ev);
    ipcRenderer.on("gh:event", h);
    return () => ipcRenderer.removeListener("gh:event", h);
  },
  notesAdd: (root, note) => ipcRenderer.invoke("notes:add", root, note),
  notesList: (root, query) => ipcRenderer.invoke("notes:list", root, query),
  notesUpdate: (root, id, patch) => ipcRenderer.invoke("notes:update", root, id, patch),
  notesReveal: (root, id) => ipcRenderer.invoke("notes:reveal", root, id),
  notesSetPrivate: (root, id, isPrivate) => ipcRenderer.invoke("notes:set-private", root, id, isPrivate),
  notesReorder: (root, ids) => ipcRenderer.invoke("notes:reorder", root, ids),
  notesDelete: (root, id) => ipcRenderer.invoke("notes:delete", root, id),
  repoFiles: (root, ref) => ipcRenderer.invoke("repo:files", root, ref),
  readRepoFile: (root, ref, path) => ipcRenderer.invoke("repo:readfile", root, ref, path),
  openExternal: (url) => ipcRenderer.invoke("open:external", url),
  executionTrace: (root, key) => ipcRenderer.invoke("execution:trace", root, key),
  executionImportTrace: () => ipcRenderer.invoke("execution:import-trace"),
  executionExportTrace: (trace, request) => ipcRenderer.invoke("execution:export-trace", trace, request),
  executionList: (root) => ipcRenderer.invoke("execution:list", root),
  executionSnapshot: (root, key, since) => ipcRenderer.invoke("execution:snapshot", root, key, since),
  executionPause: (root, key) => ipcRenderer.invoke("execution:pause", root, key),
  executionCancelPause: (root, key) => ipcRenderer.invoke("execution:cancel-pause", root, key),
  executionSavePlan: (root, key, version, edits, confirmReplace) => ipcRenderer.invoke("execution:save-plan", root, key, version, edits, confirmReplace),
  lifecycleList: (root) => ipcRenderer.invoke("lifecycle:list", root),
  lifecyclePending: () => ipcRenderer.invoke("lifecycle:pending"),
  onLifecycleOpen: (cb) => {
    const h = (_e: unknown, target: Parameters<typeof cb>[0]) => cb(target);
    ipcRenderer.on("lifecycle:open", h);
    return () => ipcRenderer.removeListener("lifecycle:open", h);
  },
  lifecyclePrefs: (patch) => ipcRenderer.invoke("lifecycle:prefs", patch),
  lifecycleTest: () => ipcRenderer.invoke("lifecycle:test"),
  lifecycleOpenProject: (root, key) => ipcRenderer.invoke("lifecycle:open-project", root, key),
  lifecycleExport: (root, key) => ipcRenderer.invoke("lifecycle:export", root, key),
  auditGenerate: (root, id) => ipcRenderer.invoke("audit:generate", root, id),
  auditView: (root, id) => ipcRenderer.invoke("audit:view", root, id),
  auditExport: (root, id, kind) => ipcRenderer.invoke("audit:export", root, id, kind),
  auditFolder: (root, id) => ipcRenderer.invoke("audit:folder", root, id),
  liveTasks: (root) => ipcRenderer.invoke("live:tasks", root),
  liveStop: (root, id, cwd) => ipcRenderer.invoke("live:stop", root, id, cwd),
  observeSubscribe: (root) => ipcRenderer.invoke("observe:subscribe", root),
  observeUnsubscribe: (root) => ipcRenderer.invoke("observe:unsubscribe", root),
  observeSnapshot: (root) => ipcRenderer.invoke("observe:snapshot", root),
  observeDetail: (root, key, agentId) => ipcRenderer.invoke("observe:detail", root, key, agentId),
  onObserveEvent: (cb) => {
    const h = (_e: unknown, ev: Parameters<typeof cb>[0]) => cb(ev);
    ipcRenderer.on("observe:event", h);
    return () => ipcRenderer.removeListener("observe:event", h);
  },
  decisionsList: (root) => ipcRenderer.invoke("decisions:list", root),
  decisionsOp: (root, op) => ipcRenderer.invoke("decisions:op", root, op),
  onDecisionsChanged: (cb) => {
    const h = (_e: unknown, c: Parameters<typeof cb>[0]) => cb(c);
    ipcRenderer.on("decisions:changed", h);
    return () => ipcRenderer.removeListener("decisions:changed", h);
  },
  notifySupport: () => ipcRenderer.invoke("notify:support"),
  notifyNative: (payload) => ipcRenderer.invoke("notify:native", payload),
  onNotifyClick: (cb) => {
    const h = (_e: unknown, id: string) => cb(id);
    ipcRenderer.on("notify:click", h);
    return () => ipcRenderer.removeListener("notify:click", h);
  },
  handoffBuild: (root, cwd, id, tokens) => ipcRenderer.invoke("handoff:build", root, cwd, id, tokens),
  promptHistory: (root) => ipcRenderer.invoke("prompts:list", root),
  usageReport: (root) => ipcRenderer.invoke("usage:report", root),
  termSessionExists: (cwd, id) => ipcRenderer.invoke("term:session-exists", cwd, id),
  termMatchSessions: (cwd, screens, taken) => ipcRenderer.invoke("term:match-sessions", cwd, screens, taken),
  pathForFile: (file) => webUtils.getPathForFile(file),
  workspaces: (root) => ipcRenderer.invoke("ws:list", root),
  workspaceChanges: (root, path) => ipcRenderer.invoke("ws:changes", root, path),
  workspaceAdopt: (root, path, name) => ipcRenderer.invoke("ws:adopt", root, path, name),
  workspaceArchive: (root, id, archived) => ipcRenderer.invoke("ws:archive", root, id, archived),
  workspaceCreatePreview: (root, req) => ipcRenderer.invoke("ws:create-preview", root, req),
  workspaceCreate: (root, req) => ipcRenderer.invoke("ws:create", root, req),
  workspaceRepair: (root, id, path) => ipcRenderer.invoke("ws:repair", root, id, path),
  workspaceDiagnose: (root, id) => ipcRenderer.invoke("ws:diagnose", root, id),
  workspaceOpen: (root, path) => ipcRenderer.invoke("ws:open", root, path),
  pickFolder: () => ipcRenderer.invoke("ws:pick-folder"),
  listSessions: (root) => ipcRenderer.invoke("trace:list", root),
  sessionTrace: (root, id) => ipcRenderer.invoke("trace:load", root, id),
  assistantList: (root) => ipcRenderer.invoke("assistant:list", root),
  assistantGet: (root, id) => ipcRenderer.invoke("assistant:get", root, id),
  assistantSend: (root, convId, text) => ipcRenderer.invoke("assistant:send", root, convId, text),
  assistantStop: (convId) => ipcRenderer.invoke("assistant:stop", convId),
  assistantDelete: (root, id) => ipcRenderer.invoke("assistant:delete", root, id),
  onAssistantEvent: (cb) => {
    const h = (_e: unknown, ev: Parameters<typeof cb>[0]) => cb(ev);
    ipcRenderer.on("assistant:event", h);
    return () => ipcRenderer.removeListener("assistant:event", h);
  },
  memory: (root) => ipcRenderer.invoke("memory:read", root),
  catalog: (root, ref) => ipcRenderer.invoke("catalog:list", root, ref ?? null),
  health: (root, ref) => ipcRenderer.invoke("health:run", root, ref ?? null),
  diagramScopes: (root) => ipcRenderer.invoke("diagram:scopes", root),
  diagramStart: (root, req) => ipcRenderer.invoke("diagram:start", root, req),
  diagramExplain: (root, id) => ipcRenderer.invoke("diagram:explain", root, id),
  diagramCancel: (jobId) => ipcRenderer.invoke("diagram:cancel", jobId),
  onDiagramEvent: (cb) => {
    const h = (_e: unknown, ev: Parameters<typeof cb>[0]) => cb(ev);
    ipcRenderer.on("diagram:event", h);
    return () => ipcRenderer.removeListener("diagram:event", h);
  },
  diagramList: (root) => ipcRenderer.invoke("diagram:list", root),
  diagramGet: (root, id) => ipcRenderer.invoke("diagram:get", root, id),
  diagramRename: (root, id, title) => ipcRenderer.invoke("diagram:rename", root, id, title),
  diagramDelete: (root, id) => ipcRenderer.invoke("diagram:delete", root, id),
  diagramSavePresentation: (root, id, p) => ipcRenderer.invoke("diagram:presentation", root, id, p),
  diagramOpenRef: (root, id, ev) => ipcRenderer.invoke("diagram:openref", root, id, ev),
  diagramMermaid: (root, id, inf) => ipcRenderer.invoke("diagram:mermaid", root, id, inf),
  diagramExport: (root, id, format, inf) => ipcRenderer.invoke("diagram:export", root, id, format, inf),
  dbStart: (root, req) => ipcRenderer.invoke("db:start", root, req),
  dbCancel: (jobId) => ipcRenderer.invoke("db:cancel", jobId),
  onDbEvent: (cb) => {
    const h = (_e: unknown, ev: Parameters<typeof cb>[0]) => cb(ev);
    ipcRenderer.on("db:event", h);
    return () => ipcRenderer.removeListener("db:event", h);
  },
  dbGet: (root) => ipcRenderer.invoke("db:get", root),
  dbSavePresentation: (root, p) => ipcRenderer.invoke("db:presentation", root, p),
  dbOpenRef: (root, ref) => ipcRenderer.invoke("db:openref", root, ref),
  dbExport: (root, format, chainId) => ipcRenderer.invoke("db:export", root, format, chainId),
  dbMermaid: (root, chainId) => ipcRenderer.invoke("db:mermaid", root, chainId),
  dbAsk: (root, jobId, question) => ipcRenderer.invoke("db:ask", root, jobId, question),
};

contextBridge.exposeInMainWorld("mate", api);
