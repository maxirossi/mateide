import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BranchRef, GithubEvent, GithubState, LoadResult, RepoSnapshot, RepoStatus, SyncResult } from "../shared";
import { AgentsView } from "./Agents";
import { BranchPicker } from "./BranchPicker";
import { FilePane, loadPaneWidth } from "./FilePane";
import { FilesView } from "./Files";
import { GitView } from "./Git";
import { GithubView, attentionCount } from "./Github";
import { Plus, FolderOpen, Icon, ICON_SIZE, NAV_ICONS, RefreshCw, SquareTerminal, type LucideIcon } from "./icons";
import { setNoteSection } from "./noteContext";
import { LiveTasksView, runningCount } from "./LiveTasks";
import { sessionsNeedingAttention } from "./attentionView";
import { ContinueContext, type ContinueApi } from "./Continue";
import { DecisionCenterView } from "./DecisionCenter";
import { MissionControlView } from "./MissionControl";
import { NotificationBell, NotifyPrefsDialog } from "./NotificationBell";
import { PromptsView } from "./Prompts";
import { UsageView } from "./Usage";
import { WorkspacesView } from "./Workspaces";
import { useDecisionLifecycle } from "./useDecisions";
import { useMissionFeed } from "./useMissionFeed";
import { useNotifications } from "./useNotifications";
import { useObserved } from "./useObserved";
import { registerTerminalOpener } from "./workspaceActions";
import type { NavTarget } from "../notify/types";
import { AssistantView } from "./Assistant";
import { DiagramsView } from "./Diagrams";
import { AutonomousView } from "./Autonomous";
import { ExecutionView, useActiveRuns } from "./Execution";
import { newProject, NewProjectWizard, OPEN_NEW_PROJECT_EVENT } from "./NewProject";
import { DatabaseView } from "./Database";
import { CatalogView } from "./Catalog";
import { FlowsView } from "./Flows";
import { HealthView } from "./Health";
import { MemoryView } from "./Memory";
import { NotesCapture, NotesView, OPEN_NOTE_EVENT, OPEN_TERMINAL_EVENT, addNote } from "./Notes";
import { QuickOpen } from "./QuickOpen";
import { StatusBar } from "./StatusBar";
import { StatusProvider } from "./Status";
import { SwitchDialog } from "./SwitchDialog";
import { TerminalPanel, type TerminalHandle } from "./Terminal";
import { setPref } from "./theme";
import { t } from "../i18n/index.ts";
import { useLang } from "../i18n/useLang.ts";
import { rich } from "./Widgets";
import { AboutDialog } from "./About";
import { LangButton } from "./LangButton";
import { ThemeButton } from "./ThemeButton";
import { ToastHost, pushToast } from "./Toasts";

type Section = "files" | "git" | "github" | "notes" | "agents" | "live" | "flows" | "assistant" | "diagrams" | "database" | "memory" | "catalog" | "health" | "mission" | "decisions" | "workspaces" | "usage" | "prompts" | "autonomous" | "execution";

const NAV: { id: Section; label: string; icon: LucideIcon }[] = [
  { id: "mission", label: "Mission Control", icon: NAV_ICONS.mission },
  { id: "execution", label: "Ejecución", icon: NAV_ICONS.execution },
  { id: "decisions", label: "Decision Center", icon: NAV_ICONS.decisions },
  { id: "files", label: "Archivos", icon: NAV_ICONS.files },
  { id: "git", label: "Git y ramas", icon: NAV_ICONS.git },
  { id: "workspaces", label: "Workspaces", icon: NAV_ICONS.workspaces },
  { id: "github", label: "GitHub", icon: NAV_ICONS.github },
  { id: "notes", label: "Notas", icon: NAV_ICONS.notes },
  { id: "agents", label: "Agentes", icon: NAV_ICONS.agents },
  { id: "flows", label: "Flujos", icon: NAV_ICONS.flows },
  { id: "live", label: "Live Tasks", icon: NAV_ICONS.live },
  { id: "assistant", label: "Asistente", icon: NAV_ICONS.assistant },
  { id: "diagrams", label: "Diagramas", icon: NAV_ICONS.diagrams },
  { id: "database", label: "Base de datos", icon: NAV_ICONS.database },
  { id: "memory", label: "Memoria", icon: NAV_ICONS.memory },
  { id: "catalog", label: "Catálogo", icon: NAV_ICONS.catalog },
  { id: "usage", label: "Gasto de tokens", icon: NAV_ICONS.usage },
  { id: "prompts", label: "Historial de prompts", icon: NAV_ICONS.prompts },
  { id: "health", label: "Salud", icon: NAV_ICONS.health },
];

type SyncState = { status: "running"; message?: string; command?: string | null } | SyncResult;

const SYNC_ICON: Record<string, string> = { running: "⟳", updated: "✓", "up-to-date": "✓", skipped: "ⓘ", failed: "⚠" };

/** Result of the pull done when switching branch; shows the command to run by hand when the app could not. */
function SyncNote({ sync, onDismiss }: { sync: SyncState; onDismiss: () => void }) {
  const [copied, setCopied] = useState(false);
  const transient = sync.status === "updated" || sync.status === "up-to-date";
  useEffect(() => {
    if (!transient) return;
    const t = setTimeout(onDismiss, 6000);
    return () => clearTimeout(t);
  }, [sync, transient, onDismiss]);
  const copy = () => {
    if (!sync.command) return;
    void navigator.clipboard.writeText(sync.command).then(() => setCopied(true));
  };
  const bad = sync.status === "failed" || sync.status === "skipped";
  return (
    <div className={`sync-note ${bad ? "sync-bad" : ""}`} role="status">
      <span aria-hidden>{SYNC_ICON[sync.status]}</span>
      <div className="sync-text">
        <div>{sync.status === "running" ? t("Actualizando el branch desde el remoto…") : sync.message}</div>
        {bad && sync.command && (
          <div className="sync-cmd">
            <span className="muted small">{t("Para hacerlo vos, en el repo:")}</span>
            <code className="mono inline-code">{sync.command}</code>
            <button onClick={copy}>{copied ? t("Copiado ✓") : t("Copiar comando")}</button>
          </div>
        )}
      </div>
      {sync.status !== "running" && <button onClick={onDismiss} aria-label={t("Cerrar aviso")}>✕</button>}
    </div>
  );
}

export function App() {
  const [snapshot, setSnapshot] = useState<RepoSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [section, setSection] = useState<Section>("files");
  /** Autonomous Mode is experimental: its menu entry only exists when the feature is turned on. */
  const [autonomous, setAutonomous] = useState(false);
  useEffect(() => void window.mate.aiEnabled().then(setAutonomous), []);
  const [wizardOpen, setWizardOpen] = useState(false);
  useEffect(() => {
    const show = () => setWizardOpen(true);
    window.addEventListener(OPEN_NEW_PROJECT_EVENT, show);
    return () => window.removeEventListener(OPEN_NEW_PROJECT_EVENT, show);
  }, []);
  useLang();
  const [aboutOpen, setAboutOpen] = useState(false);
  /** Bumped when the user accepts the "install MateIDE agents" offer; the Agentes screen then asks for confirmation. */
  const [agentsInstallReq, setAgentsInstallReq] = useState(0);
  const offeredAgents = useRef(new Set<string>());
  setNoteSection(section); // idempotent; a new section starts with an empty note context (screens report theirs in effects)
  /** Branch being viewed without checkout; null = working tree. */
  const [branch, setBranch] = useState<BranchRef | null>(null);
  const [sync, setSync] = useState<SyncState | null>(null);
  /** Branch the user picked and has not decided yet how to open (checkout or read-only). */
  const [pending, setPending] = useState<BranchRef | null>(null);
  /** Bumped after a checkout so the picker re-reads which branch is current. */
  const [stamp, setStamp] = useState(0);
  const syncSeq = useRef(0);
  const [status, setStatus] = useState<RepoStatus | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [viewInfo, setViewInfo] = useState<string[] | null>(null);
  const [termOpen, setTermOpen] = useState(false);
  // "Ver nota" (capture toast) and "Ir a Terminal" (empty Notas screen) come from components that do not own navigation.
  useEffect(() => {
    const toNotes = () => setSection("notes");
    const toTerminal = () => setTermOpen(true);
    window.addEventListener(OPEN_NOTE_EVENT, toNotes);
    window.addEventListener(OPEN_TERMINAL_EVENT, toTerminal);
    return () => {
      window.removeEventListener(OPEN_NOTE_EVENT, toNotes);
      window.removeEventListener(OPEN_TERMINAL_EVENT, toTerminal);
    };
  }, []);
  const [termMax, setTermMax] = useState(false);
  const [termCount, setTermCount] = useState(0);
  const termRef = useRef<TerminalHandle>(null);
  // The terminal panel sits under the content or in a column on its right (like VS Code's "Move Panel Right").
  const [termDock, setTermDock] = useState<"bottom" | "right">(() => {
    try {
      return localStorage.getItem("mateide.terminal.dock") === "right" ? "right" : "bottom";
    } catch {
      return "bottom";
    }
  });
  const toggleDock = () =>
    setTermDock((d) => {
      const next = d === "right" ? "bottom" : "right";
      try {
        localStorage.setItem("mateide.terminal.dock", next);
      } catch {
        /* private mode */
      }
      return next;
    });

  // Ctrl+` shows/hides the terminal panel; Ctrl+Shift+` or Ctrl+Shift+T opens a new terminal (as in VS Code).
  const termOpenRef = useRef(termOpen);
  termOpenRef.current = termOpen;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Ctrl+Alt+T opens a new terminal, only while the terminal panel is open.
      if (e.ctrlKey && e.altKey && !e.shiftKey && e.code === "KeyT") {
        if (!termOpenRef.current) return;
        e.preventDefault();
        termRef.current?.run();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.code === "Digit5") {
        e.preventDefault();
        setTermOpen(true);
        termRef.current?.split();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.code === "KeyT") {
        e.preventDefault();
        setTermOpen(true);
        termRef.current?.run();
        return;
      }
      if (!(e.ctrlKey || e.metaKey) || e.code !== "Backquote") return;
      e.preventDefault();
      if (e.shiftKey) {
        setTermOpen(true);
        termRef.current?.run();
      } else setTermOpen((o) => !o);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // A repo with no agents gets one toast per session (closing or ignoring it is enough). Nothing is written without the confirmation.
  const snapRoot = snapshot?.root ?? null;
  useEffect(() => {
    if (!snapRoot || branch !== null || offeredAgents.current.has(snapRoot)) return;
    offeredAgents.current.add(snapRoot);
    void window.mate.agentsOffer(snapRoot).then((offer) => {
      if (!offer) return;
      pushToast({
        title: t("Este repo no tiene agentes"),
        body: t("Podés copiar los agentes de MateIDE (orquestador, backend, frontend y test) a .claude/agents/."),
        tone: "info",
        actions: [
          { label: t("Instalar"), run: () => (setSection("agents"), setAgentsInstallReq((n) => n + 1)) },
        ],
      });
    });
  }, [snapRoot, branch]);


  // Live Tasks: one subscription to the observation service (snapshot, then updates), shared by the view, the menu badge and the notices.
  const observed = useObserved(snapRoot);
  // What changed between observations, kept while the app is open so Mission Control can show what happened while another section was showing.
  const missionFeed = useMissionFeed(snapRoot, observed);
  const [termSessions, setTermSessions] = useState<string[]>([]);
  const [runFocus, setRunFocus] = useState("");
  /** The run a clicked notification asked to see. */
  const [workflowFocus, setWorkflowFocus] = useState("");
  const openFlow = (id: string) => {
    setRunFocus(id);
    setSection("flows");
  };
  useEffect(() => {
    const show = (target: { workflow: string } | null) => {
      if (!target) return;
      setWorkflowFocus(target.workflow);
      setAutonomous(true);
      setSection("autonomous");
    };
    void window.mate.lifecyclePending().then(show);
    return window.mate.onLifecycleOpen(show);
  }, []);
  const agentRuns = runningCount(observed.sessions);
  const activeRuns = useActiveRuns(snapRoot);
  const needing = sessionsNeedingAttention(observed.sessions).length;

  const apply = (r: LoadResult | null) => {
    if (!r) return;
    if (r.ok) {
      setSnapshot(r.snapshot);
      setError(null);
    } else setError(r.error);
  };

  const open = (root: string, b: BranchRef | null) => {
    setBranch(b);
    void window.mate.loadRepo(root, b?.ref ?? null).then(apply);
  };

  /** Switching branch: load it right away, then fast-forward it from the remote and reload if it moved. */
  const switchTo = (root: string, b: BranchRef | null) => {
    open(root, b);
    const seq = ++syncSeq.current;
    setSync({ status: "running" });
    void window.mate.syncBranch(root, b?.ref ?? null).then((r) => {
      if (seq !== syncSeq.current) return; // the user already moved on to another branch
      setSync(r);
      if (r.changed) open(root, b);
    });
  };

  useEffect(() => {
    void window.mate.lastRepo().then((root) => {
      if (root) open(root, null);
    });
  }, []);

  // Each window says which project it shows, to tell two windows apart in the taskbar.
  useEffect(() => {
    document.title = snapshot ? `${snapshot.root.split(/[\\/]/).slice(-1)[0]} · MateIDE` : "MateIDE";
  }, [snapshot?.root]); // eslint-disable-line react-hooks/exhaustive-deps

  const pickRepo = () =>
    void window.mate.pickRepo().then((r) => {
      setBranch(null);
      setSync(null);
      apply(r);
    });

  // A folder dragged onto the window opens it. The terminal handles its own drops first (it pastes the path).
  useEffect(() => {
    const onOver = (e: DragEvent) => {
      if (e.defaultPrevented || !e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    };
    const onDrop = (e: DragEvent) => {
      const file = e.dataTransfer?.files[0];
      if (e.defaultPrevented || !file) return;
      e.preventDefault();
      const path = window.mate.pathForFile(file);
      if (!path) return;
      void window.mate.loadRepo(path, null).then((r) => {
        if (r.ok) {
          setBranch(null);
          setPending(null);
          setSync(null);
        }
        apply(r);
      });
    };
    window.addEventListener("dragover", onOver);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("drop", onDrop);
    };
  }, []);

  /** Opens the terminal panel and starts a terminal in it, from any section (button, menu, shortcut or an agent's page). */
  const openInTerminal = (command?: string, title?: string, cwd?: string) => {
    setTermOpen(true);
    termRef.current?.run({ command, title, cwd });
  };
  // Lets screens inside dialogs open a terminal in a worktree; each terminal keeps the folder it starts in.
  useEffect(() => {
    registerTerminalOpener((cwd, title, command) => openInTerminal(command, title, cwd));
    return () => registerTerminalOpener(null);
  });
  const goTerminal = (id: string) => {
    setTermOpen(true);
    termRef.current?.focusSession(id);
  };
  /** How full the context of each Claude session is, for the gauge on the terminal. */
  const contextOf = useMemo(() => {
    const out: Record<string, number> = {};
    if (observed.root === snapRoot) for (const o of observed.sessions) { const t = o.agents.find((a) => a.kind === "main")?.contextTokens; if (t) out[o.id] = t; }
    return out;
  }, [observed, snapRoot]);

  // Files picked in "Buscar archivos" open in a right-hand pane that sits beside the terminal instead of covering it.
  const [pane, setPane] = useState<{ tabs: string[]; active: string; mark?: { start: number; end: number } | null }>({ tabs: [], active: "" });
  const [paneW, setPaneW] = useState(loadPaneWidth);
  const openInPane = (path: string, mark?: { start: number; end: number }) => setPane((p) => ({ tabs: p.tabs.includes(path) ? p.tabs : [...p.tabs, path], active: path, mark: mark ?? null }));
  const closeInPane = (path: string) =>
    setPane((p) => {
      const i = p.tabs.indexOf(path);
      const tabs = p.tabs.filter((t) => t !== path);
      return { tabs, active: p.active === path ? (tabs[i] ?? tabs[i - 1] ?? "") : p.active };
    });

  // GitHub: state pushed by the main process (one poll for every window) and a toast for each event worth announcing.
  const [gh, setGh] = useState<GithubState | null>(null);
  const goGithub = useRef<() => void>(() => {});
  goGithub.current = () => setSection("github");
  useEffect(() => {
    void window.mate.githubState().then(setGh);
    const offState = window.mate.onGithubState(setGh);
    const offEvent = window.mate.onGithubEvent((ev: GithubEvent) => {
      const what: Record<GithubEvent["kind"], { title: string; tone: "ok" | "warn" | "info" }> = {
        approved: { title: t("✔ PR aprobado"), tone: "ok" },
        changes: { title: t("Pidieron cambios en tu PR"), tone: "warn" },
        merged: { title: t("PR mergeado"), tone: "ok" },
        "checks-failed": { title: t("Falló un check de tu PR"), tone: "warn" },
        "review-requested": { title: t("Te pidieron revisar un PR"), tone: "info" },
      };
      pushToast({
        ...what[ev.kind],
        body: `${ev.pr.repo}#${ev.pr.number} · ${ev.pr.title}`,
        actions: [
          { label: t("Abrir PR"), run: () => void window.mate.openExternal(ev.pr.url) },
          { label: t("Ver sección"), run: () => goGithub.current() },
        ],
      });
    });
    return () => {
      offState();
      offEvent();
    };
  }, []);

  const menuHandlers = useRef<Record<string, () => void>>({});
  menuHandlers.current = {
    "repo:open": pickRepo,
    "project:new": newProject,
    "terminal:new": () => openInTerminal(),
    "terminal:dock": () => {
      setTermOpen(true);
      toggleDock();
    },
    "terminal:split": () => {
      setTermOpen(true);
      termRef.current?.split();
    },
    "terminal:toggle": () => setTermOpen((o) => !o),
    "terminal:claude-new": () => openInTerminal("claude", "claude"),
    "terminal:claude-continue": () => openInTerminal("claude --continue", "claude"),
    "terminal:claude-resume": () => openInTerminal("claude --resume", "claude"),
    "terminal:agents": () => {
      setTermOpen(true);
      termRef.current?.openAgents();
    },
    "terminal:maximize": () => {
      setTermOpen(true);
      setTermMax((m) => !m);
    },
    "terminal:hide": () => setTermOpen(false),
    "terminal:kill": () => termRef.current?.killActive(),
    "theme:light": () => void setPref("light"),
    "theme:dark": () => void setPref("dark"),
    "theme:matrix": () => void setPref("matrix"),
    "theme:system": () => void setPref("system"),
    "help:about": () => setAboutOpen(true),
  };
  useEffect(() => window.mate.onMenuAction((action) => menuHandlers.current[action]?.()), []);

  const ref = snapshot?.ref ?? null;
  const root = snapshot?.root ?? null;
  const branchName = (ref ?? status?.branch ?? "").replace(/^refs\/(heads|remotes)\//, "");

  // Repo facts for the status bar: refreshed every 20 s and after every sync/checkout.
  const syncStatus = sync?.status;
  useEffect(() => {
    if (!root) return;
    let alive = true;
    const load = () => void window.mate.repoStatus(root, ref).then((r) => alive && setStatus(r));
    load();
    const t = setInterval(load, 20_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [root, ref, syncStatus, stamp]);

  // Notifications and the Decision Center state live at app level, so they work whatever section is showing.
  const [nav, setNav] = useState<{ n: number; target: NavTarget | null }>({ n: 0, target: null });
  const [prefsOpen, setPrefsOpen] = useState(false);
  const navigateTo = useCallback((target: NavTarget) => { setSection(target.section as Section); setNav((v) => ({ n: v.n + 1, target })); }, []);
  const notify = useNotifications({ root, ref, observed, onNavigate: navigateTo, onSwitchProject: (repo) => open(repo, null) });
  useDecisionLifecycle({ root, observed, engine: notify.engine });

  const continueApi: ContinueApi = {
    inTerminal: termSessions,
    run: (command, title, cwd) => openInTerminal(command, title, cwd),
    goTerminal,
    answer: async (id, text, resume) => {
      setTermOpen(true);
      if (termSessions.includes(id)) { termRef.current?.focusSession(id); return (await termRef.current?.send(id, text)) ?? false; }
      if (!resume) return false;
      openInTerminal(resume.command, resume.title, resume.cwd);
      termRef.current?.focusSession(id);
      return (await termRef.current?.send(id, text, { waitMs: 10_000, bootMs: 6_000 })) ?? false;
    },
    openFlow,
    handoff: async (id, cwd, contextTokens) => {
      if (!root) return { ok: false, message: t("No hay un proyecto abierto.") };
      const r = await window.mate.handoffBuild(root, cwd, id, contextTokens);
      if (!r.ok) return { ok: false, message: r.error };
      const next = crypto.randomUUID();
      openInTerminal(`claude --session-id ${next}`, t("claude · continuación"), cwd ?? undefined);
      // Pasted, never submitted: the person reads the summary, edits it if they want, and presses Enter.
      const sent = (await termRef.current?.send(next, r.text, { waitMs: 10_000, bootMs: 5_000, submit: false })) ?? false;
      return sent ? { ok: true } : { ok: false, message: t("La terminal nueva no llegó a abrirse.") };
    },
    observed: observed.root === root ? observed.sessions : [],
  };

  const viewKey = snapshot ? `${snapshot.root}:${ref}` : "";
  const attention = attentionCount(gh);

  return (
    <ContinueContext.Provider value={continueApi}>
    <StatusProvider value={setViewInfo}>
    <div className="app">
    {wizardOpen && (
      <NewProjectWizard
        onClose={() => setWizardOpen(false)}
        onCreated={(path, openIt) => {
          setWizardOpen(false);
          void window.mate.aiEnabled().then(setAutonomous);
          if (openIt) {
            setSync(null);
            open(path, null);
            setSection("files");
          } else pushToast({ title: t("Proyecto creado"), body: path, tone: "info", actions: [] });
        }}
      />
    )}
    <div className="layout" style={pane.tabs.length > 0 ? { gridTemplateColumns: `220px minmax(0, 1fr) ${paneW}px` } : undefined}>
      <nav>
        <div className="side-title">MateIDE</div>
        <div className="repo">
          <div className="repo-actions">
            <button onClick={pickRepo}>
              <Icon icon={FolderOpen} size={ICON_SIZE.action} />
              {t("Abrir repo…")}
            </button>
            <button onClick={newProject}>
              <Icon icon={Plus} size={ICON_SIZE.action} />
              {t("Nuevo proyecto")}
            </button>
            {snapshot && (
              <button onClick={() => open(snapshot.root, branch)}>
                <Icon icon={RefreshCw} size={ICON_SIZE.action} />
                {t("Refrescar")}
              </button>
            )}
          </div>
          {snapshot && <p className="repo-name" title={snapshot.root}>{snapshot.root.split(/[\\/]/).slice(-1)[0]}</p>}
          {snapshot && (
            <BranchPicker
              key={`${snapshot.root}:${stamp}`}
              root={snapshot.root}
              branch={branch}
              open={pickerOpen}
              onOpenChange={setPickerOpen}
              onChange={(b) => (b ? setPending(b) : switchTo(snapshot.root, null))}
            />
          )}
          {snapshot && <QuickOpen root={snapshot.root} branch={ref} onPick={openInPane} />}
          {error && <p className="error">{error}</p>}
        </div>
        <ul className="menu">
          {[...NAV, ...(autonomous ? [{ id: "autonomous" as const, label: "Autonomous Mode", icon: NAV_ICONS.autonomous }] : [])].map((n) => (
            <li key={n.id}>
              <button data-section={n.id} className={n.id === section ? "active" : ""} onClick={() => setSection(n.id)} title={t(n.label)}>
                <span className="nav-icon"><Icon icon={n.icon} /></span>
                <span className="nav-label">{t(n.label)}</span>
                {n.id === "execution" && activeRuns > 0 && <span className="soon nav-count" title={t("Corridas en curso")}>{activeRuns}</span>}
                {n.id === "live" && agentRuns > 0 && <span className="soon nav-count" title={t("Agentes corriendo en paralelo")}>{agentRuns}</span>}
                {n.id === "mission" && needing > 0 && <span className="soon nav-count nav-attn" title={t("Sesiones que esperan una decisión o respuesta tuya (las inferidas del texto cuentan como posibles)")}>{needing}</span>}
                {n.id === "github" && attention > 0 && <span className="soon nav-count" title={t("PRs aprobados para mergear y revisiones pedidas")}>{attention}</span>}
              </button>
            </li>
          ))}
          <li>
            <button className={termOpen ? "active" : ""} aria-pressed={termOpen} onClick={() => setTermOpen((o) => !o)} title={t("Mostrar u ocultar la terminal (Ctrl+`)")}>
              <span className="nav-icon"><Icon icon={SquareTerminal} /></span>
              <span className="nav-label">Terminal</span>
              {termCount > 0 && <span className="soon">{termCount}</span>}
            </button>
          </li>
        </ul>
        <div className="nav-foot">
          <ThemeButton />
          <LangButton />
          <button className="theme-btn" onClick={() => setAboutOpen(true)} title={t("Acerca de MateIDE")}>
            <span className="nav-icon">ⓘ</span>
            <span className="nav-label">{t("Acerca de MateIDE")}</span>
          </button>
        </div>
      </nav>
      <div className={`content ${termDock === "right" ? "dock-right" : ""}`}>
        <div className="content-main" style={{ display: termMax && termOpen && termDock === "right" ? "none" : undefined }}>
        {!snapshot && section !== "autonomous" && (
          <div className="pad-page">
            <p className="muted">{t("Abrí un repo para empezar.")}</p>
            <div className="auto-row">
              <button onClick={pickRepo}>{t("Abrir repo…")}</button>
              <button className="auto-start" onClick={newProject}>{t("Nuevo proyecto")}</button>
            </div>
          </div>
        )}
        {snapshot && branch && (
          <div className="branch-banner">
            <span>{rich(t("Viendo el branch {branch}, leído de git sin hacer checkout (solo lectura)."), { branch: <strong className="mono">{branch.name}</strong> })}</span>
            <button onClick={() => setPending(branch)}>{t("Cambiar a este branch…")}</button>
            <button onClick={() => switchTo(snapshot.root, null)}>{t("Volver a la carpeta de trabajo")}</button>
          </div>
        )}
        {snapshot && pending && (
          <SwitchDialog
            root={snapshot.root}
            branch={pending}
            onCancel={() => setPending(null)}
            onViewOnly={() => {
              switchTo(snapshot.root, pending);
              setPending(null);
            }}
            onCheckedOut={() => {
              setPending(null);
              setStamp((n) => n + 1);
              switchTo(snapshot.root, null);
            }}
          />
        )}
        {snapshot && sync && <SyncNote sync={sync} onDismiss={() => setSync(null)} />}
        <div className="sections" style={{ display: termMax && termOpen ? "none" : undefined }}>
          {autonomous && section === "autonomous" && <AutonomousView projectRoot={snapshot?.root ?? null} focus={workflowFocus} onOpenFlow={openFlow} onOpenProject={(repo) => void open(repo, null)} />}
          {snapshot && section === "execution" && <ExecutionView key={snapshot.root} root={snapshot.root} onOpenClaude={(command) => openInTerminal(command, "Claude Code")} />}
          {snapshot && section === "files" && <FilesView key={viewKey} root={snapshot.root} branch={ref} />}
          {snapshot && section === "git" && <GitView key={viewKey} root={snapshot.root} status={status} onPick={setPending} onSync={() => switchTo(snapshot.root, branch)} />}
          {section === "github" && <GithubView state={gh} onRefresh={() => window.mate.githubRefresh().then(setGh)} onTerminal={openInTerminal} />}
          {snapshot && section === "notes" && <NotesView key={snapshot.root} root={snapshot.root} branch={branchName} />}
          {snapshot && section === "live" && <LiveTasksView key={snapshot.root} root={snapshot.root} observed={observed} nav={nav} />}
          {snapshot && section === "mission" && <MissionControlView key={snapshot.root} root={snapshot.root} observed={observed} feed={missionFeed} nav={nav} onNavigate={navigateTo} onGoLive={() => setSection("live")} />}
          {snapshot && section === "decisions" && <DecisionCenterView key={snapshot.root} root={snapshot.root} observed={observed} nav={nav} onNavigate={navigateTo} />}
          {snapshot && section === "workspaces" && <WorkspacesView key={snapshot.root} root={snapshot.root} gitRef={ref} />}
          {snapshot && section === "usage" && <UsageView key={snapshot.root} root={snapshot.root} />}
          {snapshot && section === "prompts" && <PromptsView key={snapshot.root} root={snapshot.root} onOpenFlow={openFlow} onPaste={(text) => { setTermOpen(true); return termRef.current?.paste(text) ?? false; }} />}
          {snapshot && section === "flows" && <FlowsView key={`${snapshot.root}:${runFocus}`} root={snapshot.root} branch={ref} initialSession={runFocus} onResume={(command, title) => openInTerminal(command, title)} inTerminal={termSessions} onGoTerminal={(id) => { setTermOpen(true); termRef.current?.focusSession(id); }} />}
          {snapshot && section === "database" && <DatabaseView key={snapshot.root} root={snapshot.root} onOpenFile={openInPane} />}
          {snapshot && section === "diagrams" && <DiagramsView key={snapshot.root} root={snapshot.root} onOpenFile={openInPane} />}
          {snapshot && section === "assistant" && <AssistantView key={snapshot.root} root={snapshot.root} branch={ref} onOpenFile={openInPane} />}
          {snapshot && section === "memory" && <MemoryView key={snapshot.root} root={snapshot.root} />}
          {snapshot && section === "catalog" && <CatalogView key={viewKey} root={snapshot.root} branch={ref} onOpenFlow={openFlow} />}
          {snapshot && section === "health" && <HealthView key={viewKey} root={snapshot.root} branch={ref} onOpenFile={openInPane} />}
          {snapshot && section === "agents" && <AgentsView key={viewKey} installRequest={agentsInstallReq} root={snapshot.root} branch={ref} onTerminal={openInTerminal} onOpenFile={openInPane} />}
        </div>
        </div>
        <TerminalPanel ref={termRef} root={snapshot?.root ?? ""} branch={ref} open={termOpen} maximized={termMax && termOpen} dock={termDock} onDock={toggleDock} onClose={() => setTermOpen(false)} onToggleMax={() => setTermMax((m) => !m)} onCount={setTermCount} onSessions={setTermSessions} onOpenFlow={openFlow} onRestorable={() => setTermOpen(true)} contextOf={contextOf} onOpenFile={openInPane} onAddNote={(text, from) => void addNote(snapshot?.root ?? "", branchName, text, { source: "terminal", origin: from.origin })} />
      </div>
      {snapshot && pane.tabs.length > 0 && (
        <FilePane
          key={`${snapshot.root}:${ref}`}
          root={snapshot.root}
          branch={ref}
          tabs={pane.tabs}
          active={pane.active}
          mark={pane.mark}
          width={paneW}
          onWidth={setPaneW}
          onActivate={(p) => setPane((cur) => ({ ...cur, active: p, mark: null }))}
          onClose={closeInPane}
          onCloseAll={() => setPane({ tabs: [], active: "" })}
          onOpen={openInPane}
        />
      )}
    </div>
    {snapshot && (
      <StatusBar
        snapshot={snapshot}
        status={status}
        branch={branch}
        sync={sync}
        sectionLabel={section === "autonomous" ? "Autonomous Mode" : t(NAV.find((n) => n.id === section)?.label ?? "")}
        viewInfo={viewInfo}
        onBranch={() => setPickerOpen(true)}
        onSync={() => switchTo(snapshot.root, branch)}
        termOpen={termOpen}
        termCount={termCount}
        onTerminal={() => setTermOpen((o) => !o)}
        bell={<NotificationBell api={notify} onPrefs={() => setPrefsOpen(true)} />}
      />
    )}
    </div>
    {prefsOpen && <NotifyPrefsDialog root={root} api={notify} onClose={() => setPrefsOpen(false)} />}
    <ToastHost />
    {aboutOpen && <AboutDialog onClose={() => setAboutOpen(false)} />}
    <NotesCapture root={snapshot?.root ?? ""} branch={branchName} onQuote={(text) => { setTermOpen(true); if (!termRef.current?.quote(text)) pushToast({ title: t("No hay una terminal abierta"), body: t("Abrí una terminal (o una sesión de Claude) y volvé a citar."), tone: "warn" }); }} />
    </StatusProvider>
    </ContinueContext.Provider>
  );
}
