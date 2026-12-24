import "@xterm/xterm/css/xterm.css";
import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal as XTerm, ITheme } from "@xterm/xterm";
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import type { AgentDef } from "../shared";
import { Bot, ChevronDown, Columns2, Icon, PanelBottom, PanelRight, Maximize2, Minimize2, Plus, SquareTerminal, Trash2, X } from "./icons";
import { resolveRepoFile } from "./QuickOpen";
import { acceptKeys, claudeAgentQuery, claudeAgentSuggestions, expandMention, LineTracker, rememberable, suggest, type SuggestContext, type Suggestion } from "./suggest";
import { Dialog } from "./Dialog";
import { formatQuote } from "./quote";
import { t } from "../i18n/index.ts";
import { rich } from "./Widgets";
import { ContextMenu, type MenuItem } from "./Tabs";
import { currentSkin, currentTheme, THEME_EVENT } from "./theme";

// VS Code-style integrated terminal: real shells (node-pty in the main process) drawn with xterm.js, several instances,
// a menu to start Claude Code agents, and a suggestion popup that follows the cursor.

const STORE = "mateide.terminal";
const SESSION_STORE = "mateide.terminal.session"; // tabs and their last output, to pick them up again after a restart
const SAVE_DEBOUNCE_MS = 1500;
const SAVED_LINES = 400;
const MIN_H = 140;
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;
const SUGGEST_DEBOUNCE_MS = 110;
const KIND_LABEL: Record<Suggestion["kind"], string> = { command: "cmd", option: "opt", value: "val", script: "npm", branch: "git", agent: "agt", history: "hist", slash: "/cmd", skill: "skill" };

const DARK: ITheme = { foreground: "#cccccc", cursor: "#cccccc", selectionBackground: "#264f78", black: "#000000", red: "#cd3131", green: "#0dbc79", yellow: "#e5e510", blue: "#2472c8", magenta: "#bc3fbc", cyan: "#11a8cd", white: "#e5e5e5", brightBlack: "#666666", brightRed: "#f14c4c", brightGreen: "#23d18b", brightYellow: "#f5f543", brightBlue: "#3b8eea", brightMagenta: "#d670d6", brightCyan: "#29b8db", brightWhite: "#e5e5e5" };
const LIGHT: ITheme = { foreground: "#3b3b3b", cursor: "#3b3b3b", selectionBackground: "#add6ff", black: "#000000", red: "#cd3131", green: "#00bc00", yellow: "#949800", blue: "#0451a5", magenta: "#bc05bc", cyan: "#0598bc", white: "#555555", brightBlack: "#666666", brightRed: "#cd3131", brightGreen: "#14ce14", brightYellow: "#b5ba00", brightBlue: "#0451a5", brightMagenta: "#bc05bc", brightCyan: "#0598bc", brightWhite: "#a5a5a5" };


const ANSI = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const;

/** The skins declare their terminal colours as CSS tokens (themes/*.css), so no colour is repeated here. */
function tokenPalette(token: (name: string) => string): ITheme {
  const colors = ANSI.flatMap((c) => [[c, token(`--ansi-${c}`)], [`bright${c[0].toUpperCase()}${c.slice(1)}`, token(`--ansi-bright-${c}`)]]);
  return { ...Object.fromEntries(colors), foreground: token("--ansi-fg"), cursor: token("--ansi-cursor"), cursorAccent: token("--terminal-bg"), selectionBackground: token("--ansi-selection") };
}

function theme(): ITheme {
  const dark = currentTheme() === "dark";
  const style = getComputedStyle(document.documentElement);
  const token = (name: string) => style.getPropertyValue(name).trim();
  const skin = currentSkin();
  const palette = skin ? tokenPalette(token) : dark ? DARK : LIGHT;
  return { ...palette, background: token("--terminal-bg") || token("--panel") || (dark ? "#181818" : "#f8f8f8") };
}

interface Inst {
  term: XTerm;
  fit: FitAddon;
  el: HTMLDivElement;
  tracker: LineTracker;
  seq: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** The shell (not claude, vim, a build…) owns the terminal right now; refreshed as the user types. */
  atPrompt: boolean;
  fgAt: number;
  /** What started it, kept so a restart can offer to resume it. */
  command?: string;
  /** Share of the width among the terminals of its split. */
  grow: number;
}

/**
 * The text of the line being edited, if it is an @ mention. Uses what the tracker typed; when the user edited with the arrows or
 * history the tracker gave up, so read what the shell is actually showing (rows joined while they are wrapped).
 */
function mentionLine(inst: Inst): string | null {
  const t = inst.tracker;
  if (t.synced) return t.line.trimStart().startsWith("@") ? t.line : null;
  const b = inst.term.buffer.active;
  const row = b.baseY + b.cursorY;
  let start = row;
  while (start > 0 && b.getLine(start)?.isWrapped) start--;
  let text = "";
  for (let i = start; i < b.length; i++) {
    text += b.getLine(i)?.translateToString(true) ?? "";
    if (!b.getLine(i + 1)?.isWrapped) break;
  }
  return /[$#%>] (@.*)$/.exec(text)?.[1] ?? null;
}

export interface TermTab {
  id: string;
  title: string;
  exited: boolean;
  /** Claude Code session running in this tab, when known: it links the tab to the same session in history. */
  sessionId?: string;
  /** Terminals that share a group are shown side by side (a split). Alone, a terminal is its own group. */
  group: string;
  /** Folder the shell was started in when it is not the repo root (a worktree). */
  cwd?: string;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** The selection as one line: TUIs wrap long lines with a hard break and an indent, which would otherwise cut the command. */
/** GitHub links open in the browser at once. xterm's default for hyperlinks (OSC 8, which Claude prints) is a confirm() warning. */
const openLink = (uri: string) => uri.startsWith("https://github.com/") && void window.mate.openExternal(uri);

/** The path-like word under the mouse in the terminal's visible buffer ("" when the pointer is over blank space). */
function wordUnderPointer(term: XTerm, ev: MouseEvent): string {
  const screen = term.element?.querySelector(".xterm-screen") as HTMLElement | null;
  if (!screen || term.cols === 0 || term.rows === 0) return "";
  const r = screen.getBoundingClientRect();
  const col = Math.floor(((ev.clientX - r.left) / r.width) * term.cols);
  const row = Math.floor(((ev.clientY - r.top) / r.height) * term.rows);
  if (col < 0 || row < 0 || col >= term.cols || row >= term.rows) return "";
  const line = term.buffer.active.getLine(term.buffer.active.viewportY + row)?.translateToString(true) ?? "";
  const PATH = /[A-Za-z0-9_$./@~+:#-]/;
  if (!PATH.test(line[col] ?? "")) return "";
  let a = col;
  let b = col;
  while (a > 0 && PATH.test(line[a - 1])) a--;
  while (b < line.length - 1 && PATH.test(line[b + 1])) b++;
  return line.slice(a, b + 1);
}

/** A dropped path as Claude Code and shells read it: spaces and shell-special characters escaped with a backslash. */
const escapeDropped = (path: string): string => path.replace(/([^A-Za-z0-9_\-.,:+@%/=~])/g, "\\$1");

/** The screen of a tab that was running Claude Code. */
const LOOKS_CLAUDE = /shift\+tab to cycle|esc to interrupt|Claude Code v\d|\? for shortcuts|bypass permissions|auto mode on/;

const oneLine = (text: string): string => text.replace(/\s*[\r\n]+\s*/g, " ").trim();

/** A Claude command gets a session id we choose (`--session-id`) so its tab and its history session are the same thing.
 *  Resuming names the id already; `--continue` or the picker leave it unknown, and the tab simply stays unlinked. */
function withSession(command: string | undefined): { command: string | undefined; sessionId?: string } {
  if (!command || !/^claude(\s|$)/.test(command)) return { command };
  const known = /(?:--resume|-r|--session-id)[ =]+(\S+)/.exec(command)?.[1];
  if (known) return { command, sessionId: UUID.test(known) ? known : undefined };
  if (/(?:^|\s)(?:--continue|-c|--resume|-r)(?:\s|$)/.test(command)) return { command };
  const sessionId = crypto.randomUUID();
  return { command: `${command} --session-id ${sessionId}`, sessionId };
}

interface Popup {
  id: string;
  items: Suggestion[];
  selected: number;
  /** The user moved the selection with the arrows: Enter accepts instead of running the line. */
  picked: boolean;
  /** The @ launcher: the line is only a search, so Enter always accepts (a second Enter runs the command). */
  mention: boolean;
  /** Opened by `@@` inside Claude Code: Enter accepts, and accepting only writes the mention (it never runs anything). */
  inClaude?: boolean;
  x: number;
  y: number;
  /** Available height: the list scrolls when the panel is too short for all rows. */
  maxH: number;
}

export interface TerminalHandle {
  /** Opens a new terminal, optionally typing a command into it (e.g. `claude --agent mate-help`). */
  run: (opts?: { command?: string; title?: string; cwd?: string }) => void;
  /** Splits the active terminal: a new one opens beside it (like VS Code). */
  split: () => void;
  /** Shows the tab that runs this Claude session; false when none does. */
  focusSession: (sessionId: string) => boolean;
  /**
   * Types `text` into the terminal that runs this Claude session and presses Enter. When there is no such tab yet (a resume was just
   * requested) it waits up to `waitMs` for it to appear, then `bootMs` for Claude to be ready. Resolves false when it never found the tab.
   */
  send: (sessionId: string, text: string, opts?: { waitMs?: number; bootMs?: number; /** false = paste only, leave Enter to the person. Default true. */ submit?: boolean }) => Promise<boolean>;
  /** Pastes `text` as a quote at the prompt of the active terminal (never presses Enter). False when there is no terminal. */
  quote: (text: string) => boolean;
  /** Pastes `text` at the prompt of the active terminal as typed input (bracketed paste, never Enter). False when there is no terminal. */
  paste: (text: string) => boolean;
  /** Ends the terminal that is showing. */
  killActive: () => void;
  /** Opens the "Invocar un agente" menu next to its button. */
  openAgents: () => void;
}

const MIN_W = 320;

// "Guardar en notas al copiar": every copy made from a terminal (Ctrl+Shift+C or the menu) is also saved as a note. Off by default.
const COPY_NOTES_KEY = "mateide.terminal.copyToNotes";
const copyToNotes = (): boolean => {
  try {
    return localStorage.getItem(COPY_NOTES_KEY) === "on";
  } catch {
    return false;
  }
};
const setCopyToNotes = (on: boolean) => {
  try {
    localStorage.setItem(COPY_NOTES_KEY, on ? "on" : "off");
  } catch {
    /* not persisted */
  }
};

function loadPrefs(): { height: number; width: number } {
  try {
    const v = JSON.parse(localStorage.getItem(STORE) ?? "{}");
    return { height: Number.isFinite(v.height) ? Math.max(MIN_H, v.height) : 280, width: Number.isFinite(v.width) ? Math.max(MIN_W, v.width) : 640 };
  } catch {
    return { height: 280, width: 640 };
  }
}

interface Props {
  root: string;
  branch: string | null;
  open: boolean;
  maximized: boolean;
  /** Where the panel sits: under the content or in a column on its right. */
  dock: "bottom" | "right";
  onDock: () => void;
  onClose: () => void;
  onToggleMax: () => void;
  onCount: (n: number) => void;
  /** Claude sessions that have a tab, so history can say so. */
  onSessions?: (ids: string[]) => void;
  /** "Abrir archivo" on selected text that names a file of the repo. */
  onOpenFile?: (path: string) => void;
  /** "Agregar a notas" on selected text; the tab title and its Claude session say where it came from. */
  onAddNote?: (text: string, from: { origin: string; session?: string }) => void;
  /** "Ver flujo" on a tab: open that session in Flujos. */
  onOpenFlow?: (sessionId: string) => void;
  /** Tabs were left from the last run for this folder: the panel should show so they come back by themselves. */
  onRestorable?: () => void;
  /** Prompt size (tokens) of the latest response of each Claude session, by session id: how full its context is. */
  contextOf?: Record<string, number>;
}

/** The window is not in the transcript: past 200k it can only be the 1M one. */
export const contextWindow = (tokens: number): number => (tokens > 200_000 ? 1_000_000 : 200_000);
export const contextTone = (pct: number): "ok" | "wip" | "err" => (pct >= 80 ? "err" : pct >= 50 ? "wip" : "ok");

interface SavedTab {
  title: string;
  command?: string;
  sessionId?: string;
  group?: string;
  cwd?: string;
  /** Plain-text tail of the terminal (no colours), restored above the new shell. */
  text: string;
}

/** Saved tabs of every repo, keyed by folder: two windows on different projects must not overwrite each other. */
function readAllSaved(): Record<string, SavedTab[]> {
  try {
    const v = JSON.parse(localStorage.getItem(SESSION_STORE) ?? "null");
    if (!v || typeof v !== "object") return {};
    if (typeof v.root === "string" && Array.isArray(v.tabs)) return { [v.root]: v.tabs }; // format before several windows existed
    return v;
  } catch {
    return {};
  }
}

function readSaved(root: string): SavedTab[] {
  const tabs = readAllSaved()[root];
  return Array.isArray(tabs) ? tabs.filter((t: SavedTab) => t && typeof t.title === "string" && typeof t.text === "string") : [];
}

/** Last lines of the normal buffer (the alternate screen of vim/less is not worth keeping), trailing blanks dropped. */
function tailText(term: XTerm): string {
  const b = term.buffer.normal;
  const lines: string[] = [];
  for (let i = Math.max(0, b.length - SAVED_LINES); i < b.length; i++) lines.push(b.getLine(i)?.translateToString(true) ?? "");
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.join("\r\n");
}

export const TerminalPanel = forwardRef<TerminalHandle, Props>(function TerminalPanel({ root, branch, open, maximized, dock, onDock, onClose, onToggleMax, onCount, onSessions, onOpenFlow, onOpenFile, onAddNote, onRestorable, contextOf }, ref) {
  const [ctxHelp, setCtxHelp] = useState(false);
  const [tabs, setTabs] = useState<TermTab[]>([]);
  const [active, setActive] = useState("");
  const [height, setHeight] = useState(() => loadPrefs().height);
  const [width, setWidth] = useState(() => loadPrefs().width);
  const heightRef = useRef(height);
  heightRef.current = height;
  const widthRef = useRef(width);
  widthRef.current = width;
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  /** Asked only when something other than the shell prompt is running in the terminal being closed. */
  const [confirmClose, setConfirmClose] = useState<{ id: string; title: string; process: string } | null>(null);
  const [popup, setPopup] = useState<Popup | null>(null);
  const hosts = useRef<HTMLDivElement>(null);
  const insts = useRef(new Map<string, Inst>());
  const popupRef = useRef<Popup | null>(null);
  popupRef.current = popup;
  const activeRef = useRef("");
  activeRef.current = active;
  const ctx = useRef<SuggestContext>({ agents: [], slash: [], skills: [], scripts: [], branches: [], history: [] });
  const agentsRef = useRef<AgentDef[]>([]);
  const onOpenFileRef = useRef(onOpenFile);
  onOpenFileRef.current = onOpenFile;
  const onAddNoteRef = useRef(onAddNote);
  onAddNoteRef.current = onAddNote;
  const branchRef = useRef(branch);
  branchRef.current = branch;
  const rootRef = useRef(root);
  rootRef.current = root;

  // ---- repo knowledge for suggestions ----
  // The Agentes panel fires this after installing MateIDE's agents so `@mate-help` shows up without reopening the repo.
  const [agentsTick, setAgentsTick] = useState(0);
  useEffect(() => {
    const bump = () => setAgentsTick((n) => n + 1);
    window.addEventListener("mate:agents-changed", bump);
    return () => window.removeEventListener("mate:agents-changed", bump);
  }, []);
  useEffect(() => {
    if (!open || !root) return; // with no repo open there is nothing to learn from
    let alive = true;
    void window.mate.termScripts(root).then((s) => alive && (ctx.current.scripts = s));
    void window.mate.branches(root).then((b) => alive && b.ok && (ctx.current.branches = b.branches.filter((x) => !x.remote).map((x) => x.name)));
    void window.mate.agents(root, branch).then((list) => {
      if (!alive) return;
      agentsRef.current = list;
      ctx.current.agents = list.map((a) => ({ name: a.name, description: a.description }));
    });
    return () => {
      alive = false;
    };
  }, [open, root, branch, agentsTick]);

  // ---- suggestion popup ----
  const hidePopup = useCallback(() => setPopup(null), []);

  const showSuggestions = useCallback(
    (id: string, force: boolean) => {
      const inst = insts.current.get(id);
      if (!inst) return;
      const seq = ++inst.seq;
      if (inst.timer) clearTimeout(inst.timer);
      inst.timer = setTimeout(async () => {
        const t = inst.tracker;
        if (!t.synced || inst.term.buffer.active.type === "alternate") return hidePopup();
        const fg = await window.mate.termForeground(id); // only at the shell prompt: never inside claude, vim, a build…
        if (seq !== inst.seq) return hidePopup();
        // Inside Claude Code a single @ is Claude's own (files); a double @@ offers this repo's agents as `@agent-<name>`.
        const claudeQuery = fg && !fg.isShell ? claudeAgentQuery(t.line) : null;
        if (!fg?.isShell && claudeQuery === null) return hidePopup();
        const items = claudeQuery !== null ? claudeAgentSuggestions(claudeQuery, ctx.current) : suggest(t.line, ctx.current, { force });
        if (items.length === 0) return hidePopup();
        const screen = inst.el.querySelector<HTMLElement>(".xterm-screen");
        const wrap = hosts.current;
        if (!screen || !wrap) return hidePopup();
        const cellW = screen.clientWidth / inst.term.cols;
        const cellH = screen.clientHeight / inst.term.rows;
        const cur = t.line.split(/\s+/).pop() ?? "";
        const buf = inst.term.buffer.active;
        const x = Math.min(Math.max(0, (buf.cursorX - cur.length) * cellW + inst.el.offsetLeft), Math.max(0, wrap.clientWidth - 420));
        // Below the cursor if it fits, else above, else on the roomier side with a scrolling list.
        const rowTop = buf.cursorY * cellH;
        const belowTop = rowTop + cellH;
        const below = wrap.clientHeight - belowTop - 4;
        const above = rowTop - 4;
        const want = Math.min(items.length, 8) * 24 + 8 + 24; // rows + padding + footer
        let y = belowTop;
        let maxH = want;
        if (want > below) {
          if (want <= above) y = rowTop - want;
          else if (below >= above) maxH = Math.max(72, below);
          else {
            maxH = Math.max(72, above);
            y = Math.max(0, rowTop - maxH);
          }
        }
        setPopup({ id, items, selected: 0, picked: false, mention: !!items[0]?.mention, inClaude: claudeQuery !== null, x, y, maxH });
      }, SUGGEST_DEBOUNCE_MS);
    },
    [hidePopup],
  );

  const accept = useCallback(
    (index: number) => {
      const p = popupRef.current;
      const inst = p ? insts.current.get(p.id) : undefined;
      const s = p?.items[index];
      if (!p || !inst || !s) return;
      void window.mate.termWrite(p.id, acceptKeys(s));
      const t = inst.tracker;
      t.line = t.line.slice(0, t.line.length - s.replaceLen) + s.insert + (s.kind === "history" || s.raw ? "" : " ");
      if (s.back) t.synced = false; // the cursor moved left: the shell owns the line from here
      setPopup(null);
      inst.term.focus();
      // Chain: after `--agent ` offer the agents right away. An @ expansion is already a complete command: do not pile more on top.
      if (!s.raw) setTimeout(() => showSuggestions(p.id, false), 60);
    },
    [showSuggestions],
  );

  // ---- terminals ----
  const groupOf = useRef(new Map<string, string>());
  const splitRef = useRef<() => void>(() => {});
  const requestCloseRef = useRef<(id: string) => void>(() => {});
  const addSelectionNote = (id: string, sel: string) => {
    const tab = tabsRef.current.find((t) => t.id === id);
    onAddNoteRef.current?.(sel, { origin: tab?.title ?? "terminal", session: tab?.sessionId });
  };
  /** Copies the selection; with the preference on (or `alsoNote`) it is saved as a note too. */
  const copySelection = (id: string, sel: string, alsoNote = false) => {
    void navigator.clipboard.writeText(sel);
    if ((alsoNote || copyToNotes()) && sel.trim() && onAddNoteRef.current) addSelectionNote(id, sel);
  };
  const quoteIntoRef = useRef<(id: string, text: string) => boolean>(() => false);

  /** Shows the terminals of the active one's group, in creation order, and hides the rest. Returns the visible ones. */
  const applyLayout = useCallback((activeId: string): Inst[] => {
    const g = groupOf.current.get(activeId);
    const visible: Inst[] = [];
    for (const [id, inst] of insts.current) {
      const show = !!g && groupOf.current.get(id) === g;
      inst.el.style.display = show ? "block" : "none";
      if (show) visible.push(inst);
    }
    visible.forEach((inst, i) => {
      inst.el.classList.toggle("has-split", i > 0);
      inst.el.style.flexGrow = String(inst.grow);
    });
    return visible;
  }, []);

  const fitVisible = useCallback(() => {
    for (const inst of insts.current.values()) {
      if (inst.el.style.display !== "block") continue;
      try {
        inst.fit.fit();
      } catch {
        /* not laid out yet */
      }
    }
  }, []);

  const startSplitDrag = useCallback(
    (id: string, ev: MouseEvent) => {
      ev.preventDefault();
      const g = groupOf.current.get(id);
      const panes = [...insts.current.entries()].filter(([pid, i]) => groupOf.current.get(pid) === g && i.el.style.display === "block").map(([, i]) => i);
      const at = panes.findIndex((i) => i === insts.current.get(id));
      if (at < 1) return;
      for (const p of panes) p.grow = p.el.getBoundingClientRect().width; // widths as weights: the others keep their size
      const left = panes[at - 1];
      const right = panes[at];
      const total = left.grow + right.grow;
      const startX = ev.clientX;
      const startLeft = left.grow;
      let raf = 0;
      const move = (e: MouseEvent) => {
        const nl = Math.min(total - 120, Math.max(120, startLeft + e.clientX - startX));
        left.grow = nl;
        right.grow = total - nl;
        left.el.style.flexGrow = String(left.grow);
        right.el.style.flexGrow = String(right.grow);
        if (!raf) raf = requestAnimationFrame(() => ((raf = 0), fitVisible()));
      };
      const up = () => {
        window.removeEventListener("mousemove", move);
        window.removeEventListener("mouseup", up);
        document.body.classList.remove("resizing");
        fitVisible();
      };
      document.body.classList.add("resizing");
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
    },
    [fitVisible],
  );

  const closeTab = useCallback(
    (id: string, kill = true) => {
      const inst = insts.current.get(id);
      const grp = groupOf.current.get(id);
      groupOf.current.delete(id);
      if (kill) void window.mate.termKill(id);
      if (inst) {
        if (inst.timer) clearTimeout(inst.timer);
        inst.term.dispose();
        inst.el.remove();
        insts.current.delete(id);
      }
      // The person closed the last tab on purpose: forget what the previous run left, or opening a new terminal
      // would bring those old tabs (and `claude --continue`) back. Closing the app does not pass through here.
      if (insts.current.size === 0) {
        if (saveTimer.current) clearTimeout(saveTimer.current);
        saveTimer.current = null;
        try {
          localStorage.setItem(SESSION_STORE, JSON.stringify({ ...readAllSaved(), [rootRef.current]: [] }));
        } catch {
          /* nothing to forget */
        }
      }
      setPopup((p) => (p?.id === id ? null : p));
      setTabs((cur) => {
        const i = cur.findIndex((t) => t.id === id);
        const next = cur.filter((t) => t.id !== id);
        if (activeRef.current === id) {
          // Prefer a terminal of the same split, then the neighbour tab.
          const pick = (next[i]?.group === grp ? next[i] : next[i - 1]?.group === grp ? next[i - 1] : next.find((t) => t.group === grp)) ?? next[i] ?? next[i - 1];
          setActive(pick?.id ?? "");
        }
        return next;
      });
    },
    [],
  );

  const tabsRef = useRef<TermTab[]>([]);
  tabsRef.current = tabs;
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveNow = useCallback(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
    const saved: SavedTab[] = tabsRef.current.flatMap((t) => {
      const inst = insts.current.get(t.id);
      return inst ? [{ title: t.title, command: inst.command, sessionId: t.sessionId, group: t.group, cwd: t.cwd, text: tailText(inst.term) }] : [];
    });
    try {
      if (saved.length === 0 && insts.current.size === 0) return; // an empty panel must not wipe what the last session left
      localStorage.setItem(SESSION_STORE, JSON.stringify({ ...readAllSaved(), [rootRef.current]: saved }));
    } catch {
      /* private mode or quota: nothing to resume, nothing lost */
    }
  }, []);
  const saveSoon = useCallback(() => {
    if (!saveTimer.current) saveTimer.current = setTimeout(saveNow, SAVE_DEBOUNCE_MS);
  }, [saveNow]);
  useEffect(() => {
    window.addEventListener("beforeunload", saveNow);
    return () => window.removeEventListener("beforeunload", saveNow);
  }, [saveNow]);

  // Claude started some way we did not see (typed before the tracker synced, a paste, an alias): notice it by the foreground process,
  // so the tab is still saved as a Claude tab and comes back with `claude --continue` typed.
  useEffect(() => {
    const timer = setInterval(() => {
      insts.current.forEach((inst, id) => {
        if (inst.command) return;
        void window.mate.termForeground(id).then((fg) => {
          if (fg && !fg.isShell && /^claude/.test(fg.name) && !inst.command) {
            inst.command = "claude";
            saveSoon();
          }
        });
      });
    }, 5000);
    return () => clearInterval(timer);
  }, [saveSoon]);

  const create = useCallback(
    async (opts?: { command?: string; title?: string; restore?: string; sessionId?: string; group?: string; split?: boolean; cwd?: string; run?: boolean }) => {
      const wrap = hosts.current;
      if (!wrap) return;
      // xterm is loaded the first time a terminal starts, not with the app: most sessions of use never need it before the first paint.
      const [{ Terminal: XTerm }, { FitAddon }, { WebLinksAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit"), import("@xterm/addon-web-links")]);
      const id = crypto.randomUUID();
      // A split joins the group of the active terminal; otherwise (or on restore) the terminal brings its own group.
      const grp = opts?.group ?? (opts?.split ? groupOf.current.get(activeRef.current) ?? id : id);
      groupOf.current.set(id, grp);
      const linked = opts?.restore ? { command: opts.command, sessionId: opts.sessionId } : withSession(opts?.command);
      const el = document.createElement("div");
      el.className = "term-host";
      wrap.appendChild(el);
      const term = new XTerm({ fontFamily: '"Droid Sans Mono", "DejaVu Sans Mono", Menlo, Consolas, monospace', fontSize: 13, lineHeight: 1.15, cursorBlink: true, scrollback: 5000, theme: theme(), allowProposedApi: false, macOptionIsMeta: true, linkHandler: { activate: (_e, uri) => openLink(uri), allowNonHttpProtocols: false } });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.loadAddon(new WebLinksAddon((_e, uri) => openLink(uri)));
      term.open(el);
      const inst: Inst = { term, fit, el, tracker: new LineTracker(), seq: 0, timer: null, atPrompt: true, fgAt: 0, command: opts?.command, grow: 1 };
      insts.current.set(id, inst);
      // Handle on the left edge of a split pane: drag to resize it against its left neighbour.
      const handle = document.createElement("div");
      handle.className = "term-split-handle";
      el.appendChild(handle);
      handle.addEventListener("mousedown", (ev) => startSplitDrag(id, ev));
      el.addEventListener("focusin", () => setActive(id));
      // Files dragged from the OS: their paths are pasted at the prompt (Claude Code reads .md, .pdf and images from a path). No Enter.
      el.addEventListener("dragover", (ev) => {
        if (!ev.dataTransfer?.types.includes("Files")) return;
        ev.preventDefault();
        ev.dataTransfer.dropEffect = "copy";
        el.classList.add("drop-target");
      });
      el.addEventListener("dragleave", (ev) => {
        if (!el.contains(ev.relatedTarget as Node | null)) el.classList.remove("drop-target");
      });
      el.addEventListener("drop", (ev) => {
        el.classList.remove("drop-target");
        const files = [...(ev.dataTransfer?.files ?? [])];
        if (files.length === 0) return;
        ev.preventDefault();
        const paths = files.map((f) => window.mate.pathForFile(f)).filter(Boolean);
        if (paths.length === 0) return;
        term.paste(paths.map(escapeDropped).join(" ") + " ");
        term.focus();
      });
      // A new pane takes the average weight of its split, so it is not squeezed after the others were resized.
      const siblings = [...insts.current.entries()].filter(([pid]) => pid !== id && groupOf.current.get(pid) === grp).map(([, i]) => i.grow);
      if (siblings.length > 0) inst.grow = siblings.reduce((x, y) => x + y, 0) / siblings.length;
      applyLayout(id);
      requestAnimationFrame(fitVisible);
      try {
        fit.fit();
      } catch {
        /* not laid out yet: the ResizeObserver will fit it */
      }
      if (opts?.restore) term.write(`${opts.restore}\r\n\x1b[90m── ${t("sesión anterior · nueva shell abajo")} ──\x1b[0m\r\n`);

      term.onResize(({ cols, rows }) => void window.mate.termResize(id, cols, rows));
      term.onData((d) => {
        void window.mate.termWrite(id, d);
        if (Date.now() - inst.fgAt > 120) {
          inst.fgAt = Date.now();
          void window.mate.termForeground(id).then((fg) => (inst.atPrompt = !!fg?.isShell));
        }
        const submitted = inst.tracker.feed(d);
        if (submitted !== null && rememberable(submitted)) ctx.current.history = [submitted, ...ctx.current.history.filter((h) => h !== submitted)].slice(0, 200);
        if (d.includes("\r") || (d.startsWith("\x1b") && !d.startsWith("\x1b[200~"))) setPopup((p) => (p?.id === id ? null : p));
        showSuggestions(id, false);
      });
      term.attachCustomKeyEventHandler((e) => {
        if (e.type !== "keydown") return true;
        const ctrl = e.ctrlKey || e.metaKey;
        // Returning false only stops xterm from sending the key to the shell; the browser would still act on it
        // (Tab moves the focus out of the terminal, arrows scroll…), so every key handled here is also cancelled.
        const handled = () => {
          e.preventDefault();
          return false;
        };
        if (ctrl && e.shiftKey && e.code === "KeyC") {
          const sel = term.getSelection();
          if (sel) copySelection(id, sel);
          return handled();
        }
        if (ctrl && e.shiftKey && e.code === "KeyV") {
          void navigator.clipboard.readText().then((t) => t && term.paste(t));
          return handled();
        }
        if (ctrl && !e.shiftKey && !e.altKey && e.code === "KeyP") return false; // "Buscar archivos" (handled by the app)
        if (ctrl && e.shiftKey && e.code === "Digit5") return false; // split (handled by the app)
        if (ctrl && e.shiftKey && e.code === "KeyT") return false; // new terminal (handled by the app)
        if (e.ctrlKey && e.altKey && e.code === "KeyT") return false; // new terminal (handled by the app)
        if (ctrl && e.code === "Backquote") return false; // handled by the app (toggle panel); the event keeps bubbling
        if (ctrl && !e.shiftKey && e.code === "Space") {
          showSuggestions(id, true);
          return handled();
        }
        const p = popupRef.current;
        if (p && p.id === id) {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            const n = p.items.length;
            setPopup({ ...p, selected: (p.selected + (e.key === "ArrowDown" ? 1 : n - 1)) % n, picked: true });
            return handled();
          }
          if (e.key === "Tab" || (e.key === "Enter" && (p.picked || p.mention || p.inClaude))) {
            accept(p.selected);
            return handled();
          }
          if (e.key === "Escape") {
            setPopup(null);
            return handled();
          }
        }
        // Enter on a line that starts with an @ mention: replace it by the real command (the free text becomes one quoted
        // argument). Only at the shell prompt: inside Claude Code an @ belongs to Claude and must reach it untouched.
        if (e.key === "Enter" && !ctrl && !e.altKey && !e.shiftKey && inst.atPrompt && term.buffer.active.type !== "alternate") {
          const line = mentionLine(inst);
          const cmd = line ? expandMention(line, ctx.current) : null;
          if (cmd) {
            void window.mate.termWrite(id, `\x05\x15${cmd}\r`); // end of line, kill the whole line, type the command, run it
            inst.tracker.line = "";
            inst.tracker.synced = true;
            if (rememberable(cmd)) ctx.current.history = [cmd, ...ctx.current.history.filter((h) => h !== cmd)].slice(0, 200);
            setPopup(null);
            return handled();
          }
        }
        // A `claude` typed by hand at the shell prompt: give it a session id we know, so the tab can be restored on its own conversation.
        if (e.key === "Enter" && !ctrl && !e.altKey && !e.shiftKey && inst.atPrompt && term.buffer.active.type !== "alternate" && inst.tracker.synced) {
          const typed = inst.tracker.line.trim();
          if (/^claude(\s|$)/.test(typed)) {
            const linkedTyped = withSession(typed);
            inst.command = linkedTyped.command;
            if (linkedTyped.sessionId) setTabs((cur) => cur.map((t) => (t.id === id ? { ...t, sessionId: linkedTyped.sessionId } : t)));
            if (linkedTyped.command !== typed) {
              void window.mate.termWrite(id, `\x05\x15${linkedTyped.command}\r`);
              inst.tracker.line = "";
              setPopup(null);
              saveSoon();
              return handled();
            }
            saveSoon();
          }
        }
        return true;
      });
      term.element?.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        const sel = term.getSelection();
        const show = (file: string | null) =>
        setMenu({
          x: ev.clientX,
          y: ev.clientY,
          items: [
            ...(file && onOpenFileRef.current ? [{ label: t("Ver archivo · {name}", { name: file.split("/").pop() ?? "" }), onClick: () => onOpenFileRef.current?.(file) }] : []),
            ...(oneLine(sel)
              ? [
                  {
                    label: t("Ejecutar comando"),
                    // Pasted (so bracketed-paste is honoured) and then Enter: Claude runs a `! cmd` line, a shell runs the command.
                    onClick: () => {
                      term.paste(oneLine(sel));
                      setTimeout(() => void window.mate.termWrite(id, "\r"), 60);
                      term.focus();
                    },
                  },
                ]
              : []),
            { label: t("Copiar"), onClick: () => copySelection(id, sel), disabled: !sel },
            ...(sel.trim() ? [{ label: t("Citar"), onClick: () => { quoteIntoRef.current(id, sel); } }] : []),
            ...(sel.trim() && onAddNoteRef.current
              ? [
                  { label: t("Copiar y agregar a notas"), onClick: () => copySelection(id, sel, true) },
                  { label: t("Agregar a notas"), onClick: () => addSelectionNote(id, sel) },
                ]
              : []),
            ...(onAddNoteRef.current ? [{ label: `${copyToNotes() ? "✓ " : ""}${t("Guardar en notas al copiar")}`, onClick: () => setCopyToNotes(!copyToNotes()) }] : []),
            { label: t("Pegar"), onClick: () => void navigator.clipboard.readText().then((t) => t && term.paste(t)) },
            { label: t("Seleccionar todo"), onClick: () => term.selectAll() },
            { label: "", separator: true },
            { label: t("Dividir terminal"), onClick: () => splitRef.current() },
            { label: t("Cerrar esta terminal"), onClick: () => requestCloseRef.current(id) },
            { label: t("Limpiar"), onClick: () => term.clear() },
          ],
        });
        // The "Abrir archivo" entry needs the repo index (cached after the first use), so the menu opens once it answers.
        // A selection wins; with none, the word under the pointer is used, so no selecting is needed.
        const text = oneLine(sel) || wordUnderPointer(term, ev);
        void (text ? resolveRepoFile(rootRef.current, branchRef.current, text, { loose: !oneLine(sel) }) : Promise.resolve(null)).then(show, () => show(null));
      });

      const title = opts?.title ?? "bash";
      setTabs((cur) => {
        const entry: TermTab = { id, title, exited: false, sessionId: linked.sessionId, group: grp, cwd: opts?.cwd };
        let at = cur.length;
        for (let i = cur.length - 1; i >= 0; i--) {
          if (cur[i].group === grp) {
            at = i + 1; // beside the terminals it splits with
            break;
          }
        }
        return [...cur.slice(0, at), entry, ...cur.slice(at)];
      });
      setActive(id);
      term.focus();
      const res = await window.mate.termCreate({ id, cwd: opts?.cwd ?? rootRef.current, cols: term.cols, rows: term.rows, command: opts?.restore ? undefined : linked.command });
      if (!res.ok) {
        term.write(`\r\n\x1b[31m${res.error}\x1b[0m\r\n`);
        setTabs((cur) => cur.map((t) => (t.id === id ? { ...t, exited: true } : t)));
      } else if (!opts?.title) {
        setTabs((cur) => cur.map((t) => (t.id === id ? { ...t, title: res.shell } : t)));
      }
      // A restored Claude tab starts Claude again on its own conversation (the saved id), so the last answers come back with it.
      // Without a known id (`--continue`, the picker) the command is only typed: several tabs would all resume "the last one".
      if (res.ok && opts?.restore && opts.command) {
        const cmd = opts.command;
        const cwd = opts.cwd ?? rootRef.current;
        void (async () => {
          let line = cmd;
          let run = !/^claude\b/.test(cmd) ? false : !!opts.sessionId;
          if (/^claude\b/.test(cmd) && opts.sessionId) {
            const saved = await window.mate.termSessionExists(cwd, opts.sessionId).catch(() => false);
            line = saved ? `claude --resume ${opts.sessionId}` : `claude --session-id ${opts.sessionId}`; // never talked to: same id, fresh start
          } else if (/^claude\b/.test(cmd)) {
            line = "claude --continue";
            run = !!opts.run; // only one such tab: "the last conversation" is unambiguous
          }
          setTimeout(() => void window.mate.termWrite(id, run ? `${line}\r` : line), 900);
        })();
      }
      saveSoon();
    },
    [accept, showSuggestions, saveSoon, applyLayout, fitVisible, startSplitDrag],
  );

  // Closing from the menu: straight away at the prompt, with a question when a process (claude, a build, a server…) is running.
  requestCloseRef.current = async (id: string) => {
    const fg = await window.mate.termForeground(id);
    const tab = tabsRef.current.find((t) => t.id === id);
    if (fg && !fg.isShell && !tab?.exited) setConfirmClose({ id, title: tab?.title ?? "terminal", process: fg.name || t("un proceso") });
    else closeTab(id);
  };

  const MAX_PANES = 4;
  splitRef.current = () => {
    const g = tabsRef.current.find((t) => t.id === activeRef.current)?.group;
    if (!g) return void create({ split: false }); // nothing to split yet: just open a terminal
    if (tabsRef.current.filter((t) => t.group === g).length >= MAX_PANES) return;
    void create({ split: true, cwd: tabsRef.current.find((t) => t.id === activeRef.current)?.cwd });
  };

  const panelEl = useRef<HTMLElement>(null);
  const openRef = useRef(open);
  openRef.current = open;
  /** Terminals requested while the panel was hidden: xterm cannot measure a hidden container, so they start once it shows. */
  const queued = useRef<{ command?: string; title?: string; cwd?: string }[]>([]);
  /** Quote into one terminal: Markdown for a Claude session, plain text for a shell. Paste (bracketed), so nothing runs. */
  const quoteInto = (id: string, text: string): boolean => {
    const inst = insts.current.get(id);
    const tab = tabsRef.current.find((t) => t.id === id);
    const out = formatQuote(text, !!tab?.sessionId);
    if (!inst || !out) return false;
    inst.term.paste(out);
    setActive(id);
    requestAnimationFrame(() => requestAnimationFrame(() => { if (inst.el.style.display !== "none") inst.term.focus(); }));
    return true;
  };
  quoteIntoRef.current = quoteInto;
  useImperativeHandle(
    ref,
    () => ({
      quote: (text) => !!activeRef.current && quoteInto(activeRef.current, text),
      paste: (text) => {
        const inst = activeRef.current ? insts.current.get(activeRef.current) : undefined;
        if (!inst || !text) return false;
        inst.term.paste(text);
        inst.term.focus();
        return true;
      },
      run: (opts) => (openRef.current ? void create(opts) : queued.current.push(opts ?? {})),
      send: async (sessionId, text, opts) => {
        const deadline = Date.now() + (opts?.waitMs ?? 0);
        let tab = tabsRef.current.find((t) => t.sessionId === sessionId && !t.exited);
        while (!tab && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 250));
          tab = tabsRef.current.find((t) => t.sessionId === sessionId && !t.exited);
        }
        if (!tab) return false;
        if (opts?.bootMs) await new Promise((r) => setTimeout(r, opts.bootMs));
        // Bracketed paste keeps a multi-line answer as ONE message; Enter is a separate keystroke so Claude has taken the paste first.
        await window.mate.termWrite(tab.id, `\x1b[200~${text}\x1b[201~`);
        if (opts?.submit === false) return true;
        await new Promise((r) => setTimeout(r, 150));
        await window.mate.termWrite(tab.id, "\r");
        return true;
      },
      focusSession: (sessionId) => {
        const tab = tabsRef.current.find((t) => t.sessionId === sessionId);
        if (!tab) return false;
        setActive(tab.id);
        // The tab may already be the active one (no state change then), and the panel may have just opened: show, refit, focus.
        const reveal = () => {
          const inst = insts.current.get(tab.id);
          if (!inst) return;
          inst.el.style.display = "block";
          try {
            inst.fit.fit();
          } catch {
            /* hidden */
          }
          inst.term.scrollToBottom();
          inst.term.focus();
        };
        requestAnimationFrame(() => requestAnimationFrame(reveal));
        return true;
      },
      split: () => splitRef.current(),
      killActive: () => activeRef.current && closeTab(activeRef.current),
      openAgents: () => {
        // The button only has a position once the panel is visible, so wait a frame when it was just opened.
        const show = () => {
          const btn = panelEl.current?.querySelector<HTMLElement>(".term-agent-btn");
          if (btn) openAgentsAt(btn.getBoundingClientRect());
        };
        requestAnimationFrame(() => requestAnimationFrame(show));
      },
    }),
    [create, closeTab], // eslint-disable-line react-hooks/exhaustive-deps
  );

  // Output and exit events from the main process.
  useEffect(() => {
    void window.mate.termReset(); // a reload of the page leaves orphan shells: start clean
    const off = window.mate.onTermEvent((ev) => {
      const inst = insts.current.get(ev.id);
      if (!inst) return;
      if (ev.type === "data") {
        inst.term.write(ev.data);
        saveSoon();
        return;
      }
      if (ev.code === 0) {
        closeTab(ev.id, false); // `exit` closes the terminal, like VS Code
      } else {
        const ended = ev.signal ? t("El proceso terminó con código {code} (señal {signal})", { code: ev.code, signal: ev.signal }) : t("El proceso terminó con código {code}", { code: ev.code });
        inst.term.write(`\r\n\x1b[90m[${ended}]\x1b[0m\r\n`);
        setTabs((cur) => cur.map((t) => (t.id === ev.id ? { ...t, exited: true } : t)));
      }
    });
    return () => {
      off();
      for (const [id, inst] of insts.current) {
        inst.term.dispose();
        void window.mate.termKill(id);
      }
      insts.current.clear();
    };
  }, [closeTab]);

  useEffect(() => onCount(tabs.length), [tabs.length, onCount]);
  const sessionKey = tabs.flatMap((t) => (t.sessionId ? [t.sessionId] : [])).join(",");
  useEffect(() => onSessions?.(sessionKey ? sessionKey.split(",") : []), [sessionKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Tabs left by the last run: show the panel so they come back without the person opening it.
  const offered = useRef("");
  useEffect(() => {
    if (!root || open || offered.current === root) return;
    offered.current = root;
    if (readSaved(root).length > 0) onRestorable?.();
  }, [root]); // eslint-disable-line react-hooks/exhaustive-deps

  // When the panel shows: start what was requested while it was hidden, or a first terminal if there is none.
  useEffect(() => {
    if (!open) return;
    const wanted = queued.current.splice(0);
    if (wanted.length > 0) wanted.forEach((w) => void create(w));
    else if (tabs.length === 0 && insts.current.size === 0) {
      const saved = readSaved(rootRef.current);
      if (saved.length === 0) void create();
      else {
        // Tabs saved before Claude was tracked have no command: tell Claude tabs apart by what their screen showed,
        // then pair each with its own conversation by comparing the screen with the transcripts.
        const withCmd = saved.map((t) => ({ ...t, command: t.command ?? (LOOKS_CLAUDE.test(t.text) ? "claude" : undefined) }));
        const cwd = rootRef.current;
        void (async () => {
          const orphans = withCmd.flatMap((t, i) => (t.command === "claude" && !t.sessionId ? [i] : []));
          if (orphans.length > 0) {
            const taken = withCmd.flatMap((t) => (t.sessionId ? [t.sessionId] : []));
            const ids = await window.mate.termMatchSessions(cwd, orphans.map((i) => withCmd[i].text), taken).catch(() => [] as (string | null)[]);
            orphans.forEach((i, k) => {
              if (ids[k]) withCmd[i].sessionId = ids[k]!;
            });
          }
          const unknown = withCmd.filter((t) => t.command === "claude" && !t.sessionId).length;
          withCmd.forEach((t) => void create({ title: t.title, command: t.command, restore: t.text, sessionId: t.sessionId, group: t.group, cwd: t.cwd, run: unknown === 1 && t.command === "claude" && !t.sessionId }));
        })();
      }
    }
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  // Show the group of the active terminal (a split shows several side by side), refit them and focus the active one.
  useEffect(() => {
    const visible = applyLayout(active);
    setPopup(null);
    if (!open || !active) return;
    const inst = insts.current.get(active);
    requestAnimationFrame(() => {
      for (const v of visible) {
        try {
          v.fit.fit();
        } catch {
          /* hidden */
        }
        v.term.refresh(0, v.term.rows - 1); // rows drawn while hidden may have been measured wrongly
      }
      inst?.term.focus();
    });
  }, [active, open, maximized, height, width, dock, tabs.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep the active terminal fitted to the panel as it is resized.
  useEffect(() => {
    const wrap = hosts.current;
    if (!wrap) return;
    const ro = new ResizeObserver(() => {
      if (wrap.clientWidth > 0 && wrap.clientHeight > 0) fitVisible();
    });
    ro.observe(wrap);
    return () => ro.disconnect();
  }, []);

  // The terminal re-themes when the app theme changes (light, dark, or the system following the OS).
  useEffect(() => {
    const apply = () => insts.current.forEach((i) => (i.term.options.theme = theme()));
    window.addEventListener(THEME_EVENT, apply);
    return () => window.removeEventListener(THEME_EVENT, apply);
  }, []);

  // ---- resize by dragging the top edge ----
  const startDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startX = e.clientX;
    const startH = height;
    const startW = width;
    const right = dock === "right";
    const move = (ev: MouseEvent) =>
      right
        ? setWidth(Math.min(window.innerWidth - 220 - 360, Math.max(MIN_W, startW + (startX - ev.clientX))))
        : setHeight(Math.min(window.innerHeight - 200, Math.max(MIN_H, startH + (startY - ev.clientY))));
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      document.body.classList.remove("resizing");
      // Both sizes are kept: the panel remembers its height at the bottom and its width on the right.
      try {
        localStorage.setItem(STORE, JSON.stringify({ height: heightRef.current, width: widthRef.current }));
      } catch {
        /* private mode */
      }
    };
    document.body.classList.add("resizing");
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  // ---- agents menu ----
  const openAgentsAt = (r: DOMRect) => {
    const first = (d: string) => d.split(/(?<=[.!?])\s/)[0].slice(0, 70);
    const agents = agentsRef.current;
    const items: MenuItem[] = [
      { label: t("Claude Code · sesión nueva"), onClick: () => void create({ command: "claude", title: "claude" }) },
      { label: t("Claude Code · continuar la última conversación"), onClick: () => void create({ command: "claude --continue", title: "claude" }) },
      { label: t("Claude Code · retomar una conversación…"), onClick: () => void create({ command: "claude --resume", title: "claude" }) },
      { label: "", separator: true },
      ...agents.filter((a) => SAFE_NAME.test(a.name)).map((a) => ({ label: `${a.name}${a.description ? ` — ${first(a.description)}` : ""}`, onClick: () => void create({ command: `claude --agent ${a.name}`, title: a.name }) })),
    ];
    if (agents.length === 0) items.push({ label: t("(este repo no define agentes)"), disabled: true });
    setMenu({ x: Math.max(8, r.right - 360), y: r.top - Math.min(items.length * 28 + 12, 420), items });
  };
  const openAgents = (e: React.MouseEvent<HTMLButtonElement>) => openAgentsAt(e.currentTarget.getBoundingClientRect());

  // ---- reorder tabs by dragging (a split moves as one block, so its panes stay together) ----
  const [dragGroup, setDragGroup] = useState<string | null>(null);
  const [overGroup, setOverGroup] = useState<{ id: string; after: boolean } | null>(null);
  const moveGroup = (from: string, to: string, after: boolean) => {
    if (from === to) return;
    setTabs((cur) => {
      const moving = cur.filter((t) => t.group === from);
      const rest = cur.filter((t) => t.group !== from);
      const at = rest.findIndex((t) => t.group === to);
      if (moving.length === 0 || at < 0) return cur;
      let idx = at;
      if (after) while (idx + 1 < rest.length && rest[idx + 1].group === to) idx++;
      const next = [...rest.slice(0, after ? idx + 1 : at), ...moving, ...rest.slice(after ? idx + 1 : at)];
      return next.every((t, i) => t === cur[i]) ? cur : next;
    });
  };
  const activeTab = tabs.find((t) => t.id === active);
  const groups = tabs.reduce<{ id: string; panes: TermTab[] }[]>((acc, t) => {
    const g = acc.find((x) => x.id === t.group);
    if (g) g.panes.push(t);
    else acc.push({ id: t.group, panes: [t] });
    return acc;
  }, []);
  return (
    <section ref={panelEl} className={`term-panel ${open ? "" : "hidden"} ${maximized ? "max" : ""} ${dock === "right" ? "dock-right" : ""}`} style={maximized ? undefined : dock === "right" ? { width } : { height }} aria-label="Terminal">
      {!maximized && <div className="term-resizer" onMouseDown={startDrag} title={dock === "right" ? t("Arrastrá para cambiar el ancho") : t("Arrastrá para cambiar la altura")} />}
      <div className="term-head">
        <span className="term-title">Terminal</span>
        <div className="term-tabs" role="tablist">
          {groups.map((g) => (
            <div
              key={g.id}
              className={`term-group ${g.panes.length > 1 ? "split" : ""}${dragGroup === g.id ? " dragging" : ""}${overGroup?.id === g.id && dragGroup !== g.id ? (overGroup.after ? " drop-after" : " drop-before") : ""}`}
              draggable
              onDragStart={(e) => { setDragGroup(g.id); e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", g.id); }}
              onDragOver={(e) => {
                if (!dragGroup) return;
                e.preventDefault(); e.dataTransfer.dropEffect = "move";
                const r = e.currentTarget.getBoundingClientRect();
                const after = e.clientX > r.left + r.width / 2;
                if (overGroup?.id !== g.id || overGroup.after !== after) setOverGroup({ id: g.id, after });
              }}
              onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOverGroup((o) => (o?.id === g.id ? null : o)); }}
              onDrop={(e) => { e.preventDefault(); if (dragGroup) moveGroup(dragGroup, g.id, overGroup?.id === g.id ? overGroup.after : false); setDragGroup(null); setOverGroup(null); }}
              onDragEnd={() => { setDragGroup(null); setOverGroup(null); }}
            >
              {g.panes.map((tab) => (
                <div key={tab.id} role="tab" aria-selected={tab.id === active} className={`term-tab ${tab.id === active ? "active" : tab.group === activeTab?.group ? "in-group" : ""} ${tab.exited ? "exited" : ""}`} onClick={() => setActive(tab.id)} title={tab.title}>
                  <Icon icon={SquareTerminal} size={14} />
                  <span className="term-tab-name">{tab.title}</span>
                  <button className="etab-close" style={{ opacity: 1 }} aria-label={t("Cerrar terminal {title}", { title: tab.title })} onClick={(e) => { e.stopPropagation(); closeTab(tab.id); }}>
                    <Icon icon={X} size={13} />
                  </button>
                </div>
              ))}
            </div>
          ))}
        </div>
        <div className="term-actions">
          {(() => {
            const tokens = activeTab?.sessionId ? contextOf?.[activeTab.sessionId] : undefined;
            if (!tokens) return null;
            const pct = Math.min(100, Math.round((tokens / contextWindow(tokens)) * 100));
            return (
              <button className={`term-ctx ctx-${contextTone(pct)}`} aria-label={t("Contexto usado: {pct}%", { pct })} title={t("Contexto: ~{used}k de {total}k tokens (estimado). Clic para ver qué hacer.", { used: Math.round(tokens / 1000), total: contextWindow(tokens) / 1000 })} onClick={() => setCtxHelp((v) => !v)}>
                ctx {pct}%
              </button>
            );
          })()}
          <button className="icon-btn" aria-label={t("Nueva terminal")} title={t("Nueva terminal (Ctrl+Alt+T, Ctrl+Shift+T o Ctrl+Shift+`)")} onClick={() => void create()}><Icon icon={Plus} size={16} /></button>
          <button className="icon-btn" aria-label={dock === "right" ? t("Mover el panel abajo") : t("Mover el panel a la derecha")} title={dock === "right" ? t("Mover el panel abajo") : t("Mover el panel a la derecha")} onClick={onDock}><Icon icon={dock === "right" ? PanelBottom : PanelRight} size={16} /></button>
          <button className="icon-btn" aria-label={t("Dividir la terminal")} title={t("Dividir la terminal (Ctrl+Shift+5)")} disabled={!activeTab} onClick={() => splitRef.current()}><Icon icon={Columns2} size={16} /></button>
          <button className="term-agent-btn" onClick={openAgents} title={t("Invocar un agente con Claude Code")}>
            <Icon icon={Bot} size={16} /> {t("Agente")} <Icon icon={ChevronDown} size={14} />
          </button>
          <button className="icon-btn" aria-label={t("Terminar la terminal activa")} title={t("Terminar la terminal activa")} disabled={!activeTab} onClick={() => active && closeTab(active)}><Icon icon={Trash2} size={16} /></button>
          <button className="icon-btn" aria-label={maximized ? t("Restaurar el tamaño del panel") : t("Maximizar el panel")} title={maximized ? t("Restaurar") : t("Maximizar")} onClick={onToggleMax}><Icon icon={maximized ? Minimize2 : Maximize2} size={16} /></button>
          <button className="icon-btn" aria-label={t("Cerrar el panel (las terminales siguen activas)")} title={t("Cerrar el panel (Ctrl+`)")} onClick={onClose}><Icon icon={X} size={16} /></button>
        </div>
      </div>
      <div className="term-hosts" ref={hosts}>
        {ctxHelp && activeTab?.sessionId && contextOf?.[activeTab.sessionId] && (
          <div className="term-ctx-help" role="dialog" aria-label={t("Ayuda sobre el contexto")}>
            <strong>{t("Contexto de esta conversación")}</strong>
            <p>{t("Verde: hasta 50% · naranja: 50–80% · rojo: desde 80%. Cuanto más lleno, más caro y menos preciso responde Claude.")}</p>
            <ul>
              <li>{rich(t("{compact} resume la conversación y libera espacio; podés agregar foco: {example}."), { compact: <code>/compact</code>, example: <code>{t("/compact conservá lo de la migración")}</code> })}</li>
              <li>{rich(t("{clear} empieza de cero en la misma terminal."), { clear: <code>/clear</code> })}</li>
              <li>{rich(t("{context} muestra en qué se va el espacio."), { context: <code>/context</code> })}</li>
              <li>{t("Para tareas distintas, abrí una sesión nueva en otra tab.")}</li>
            </ul>
            <div className="term-ctx-actions">
              <button onClick={() => { void window.mate.termWrite(active, "/compact"); setCtxHelp(false); }}>{t("Escribir /compact")}</button>
              <button onClick={() => setCtxHelp(false)}>{t("Cerrar")}</button>
            </div>
            <span className="muted small">{t("Se escribe sin enviar: revisalo y apretá Enter. El porcentaje es una estimación (la ventana real no figura en el transcript).")}</span>
          </div>
        )}
        {popup && (
          <ul className="sg-popup" role="listbox" aria-label={t("Sugerencias")} style={{ left: popup.x, top: popup.y, maxHeight: popup.maxH }}>
            {popup.items.map((s, i) => (
              <li key={`${s.kind}:${s.label}:${i}`} role="option" aria-selected={i === popup.selected} className={`sg-item ${i === popup.selected ? "sel" : ""}`} ref={i === popup.selected ? (el) => el?.scrollIntoView({ block: "nearest" }) : undefined} onMouseDown={(e) => { e.preventDefault(); accept(i); }} onMouseEnter={() => setPopup((p) => (p ? { ...p, selected: i } : p))}>
                <span className={`sg-kind sg-${s.kind}`}>{KIND_LABEL[s.kind]}</span>
                <span className="sg-label mono">{s.label}</span>
                <span className="sg-detail">{s.detail}</span>
              </li>
            ))}
            <li className="sg-foot muted small">{popup.inClaude ? t("↑↓ elegir · Tab o Enter insertan @agent-… · Esc cierra") : popup.mention ? t("↑↓ elegir · Tab o Enter completan la línea · otro Enter la ejecuta · Esc cierra") : t("↑↓ elegir · Tab aceptar · Esc cerrar")}</li>
          </ul>
        )}
      </div>
      {confirmClose && (
        <Dialog title={t("¿Cerrar esta terminal?")} onClose={() => setConfirmClose(null)}>
          <p>
            {rich(t("Todavía está corriendo {process} en «{title}». Si la cerrás, se interrumpe."), { process: <span className="mono">{confirmClose.process}</span>, title: confirmClose.title })}
          </p>
          <div className="dialog-actions">
            <button onClick={() => setConfirmClose(null)}>{t("Cancelar")}</button>
            <button className="primary" onClick={() => { const id = confirmClose.id; setConfirmClose(null); closeTab(id); }}>{t("Cerrar igual")}</button>
          </div>
        </Dialog>
      )}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
    </section>
  );
});
