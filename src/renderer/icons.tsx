import { CircleGauge, Cpu, Scale, LayoutDashboard, FolderGit2, Coins, History, Bell, BellOff, ChevronRight, Eye, EyeOff, Lock, Activity, Database, Network, Brain, HeartPulse, Library, Sparkles, Workflow, Copy, GripVertical, LayoutGrid, List, Pencil, Search, StickyNote, Bot, Check, ChevronDown, Columns2, PanelBottom, PanelRight, Ellipsis, FolderOpen, FolderTree, GitBranch, GitPullRequest, Maximize2, Minimize2, Monitor, Moon, Plus, RefreshCw, SquareTerminal, Sun, Trash2, X, type LucideIcon } from "lucide-react";

// Single place for the app's icons: one family (lucide, bundled, works offline), one stroke weight, and shared defaults.
// Only the icons listed here are imported, so the bundle keeps just these.

export const ICON_SIZE = { nav: 18, action: 16 } as const;
export const ICON_STROKE = 1.75;

/** Decorative icon: hidden from assistive tech, drawn with currentColor and a stroke that stays constant across sizes. */
export function Icon({ icon: Glyph, size = ICON_SIZE.nav, className }: { icon: LucideIcon; size?: number; className?: string }) {
  return <Glyph size={size} strokeWidth={ICON_STROKE} absoluteStrokeWidth aria-hidden="true" focusable="false" className={`ui-icon${className ? ` ${className}` : ""}`} />;
}

/** Sidebar sections, by id. */
export const NAV_ICONS = {
  files: FolderTree,
  git: GitBranch,
  github: GitPullRequest,
  notes: StickyNote,
  agents: Bot,
  live: Activity,
  flows: Workflow,
  assistant: Sparkles,
  diagrams: Network,
  database: Database,
  memory: Brain,
  catalog: Library,
  health: HeartPulse,
  mission: LayoutDashboard,
  decisions: Scale,
  workspaces: FolderGit2,
  usage: Coins,
  prompts: History,
  autonomous: Cpu,
  execution: CircleGauge,
} satisfies Record<string, LucideIcon>;

export { ChevronRight, Bell, BellOff, Eye, EyeOff, Lock, Copy, GripVertical, GitPullRequest, LayoutGrid, List, Pencil, Search, Bot, Check, ChevronDown, Columns2, PanelBottom, PanelRight, Ellipsis, FolderOpen, GitBranch, Maximize2, Minimize2, Monitor, Moon, Plus, RefreshCw, SquareTerminal, Sun, Trash2, X };
export type { LucideIcon };
