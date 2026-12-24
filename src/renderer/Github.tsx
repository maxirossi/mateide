import { useState } from "react";
import type { GithubState, PrInfo } from "../shared";
import { PrPanel } from "./PrPanel";
import { Icon, RefreshCw } from "./icons";

// "GitHub" section: the user's open PRs and the ones waiting for their review, read through `gh` by the main process
// (see main/github.ts). When `gh` is missing or has no session, it explains how to fix it for this OS.

const open = (url: string) => void window.mate.openExternal(url);

const DECISION: Record<string, { label: string; cls: string }> = {
  APPROVED: { label: "Aprobado", cls: "pr-ok" },
  CHANGES_REQUESTED: { label: "Cambios pedidos", cls: "pr-bad" },
  REVIEW_REQUIRED: { label: "Revisión pendiente", cls: "pr-wait" },
};
const CHECKS: Record<string, { label: string; cls: string }> = {
  SUCCESS: { label: "Checks ✓", cls: "pr-ok" },
  FAILURE: { label: "Checks ✗", cls: "pr-bad" },
  ERROR: { label: "Checks ✗", cls: "pr-bad" },
  PENDING: { label: "Checks …", cls: "pr-wait" },
  EXPECTED: { label: "Checks …", cls: "pr-wait" },
};

function PrRow({ pr, showAuthor, selected, onSelect }: { pr: PrInfo; showAuthor?: boolean; selected?: boolean; onSelect: (pr: PrInfo) => void }) {
  const d = pr.decision ? DECISION[pr.decision] : null;
  const c = pr.checks ? CHECKS[pr.checks] : null;
  return (
    <li>
      <button className={`pr-row${selected ? " sel" : ""}`} onClick={() => onSelect(pr)} title="Ver el detalle">
        <span className="pr-title">{pr.title}</span>
        <span className="pr-meta muted mono">
          {pr.repo}#{pr.number}
          {showAuthor && pr.author ? ` · de ${pr.author}` : ""}
        </span>
        <span className="pr-badges">
          {pr.isDraft && <span className="pr-chip pr-wait">Draft</span>}
          {pr.state === "MERGED" && <span className="pr-chip pr-ok">Mergeado</span>}
          {d && pr.state === "OPEN" && <span className={`pr-chip ${d.cls}`}>{d.label}</span>}
          {c && pr.state === "OPEN" && <span className={`pr-chip ${c.cls}`}>{c.label}</span>}
        </span>
      </button>
    </li>
  );
}

function Group({ title, prs, empty, showAuthor, selectedId, onSelect }: { title: string; prs: PrInfo[]; empty: string; showAuthor?: boolean; selectedId: string | null; onSelect: (pr: PrInfo) => void }) {
  return (
    <section className="card pr-group">
      <h2>{title} <span className="muted">({prs.length})</span></h2>
      {prs.length === 0 ? <p className="muted">{empty}</p> : <ul className="plain pr-list">{prs.map((p) => <PrRow key={p.id} pr={p} showAuthor={showAuthor} selected={p.id === selectedId} onSelect={onSelect} />)}</ul>}
    </section>
  );
}

interface Step {
  label: string;
  command: string;
}

const APT = 'sudo mkdir -p -m 755 /etc/apt/keyrings && wget -qO- https://cli.github.com/packages/githubcli-archive-keyring.gpg | sudo tee /etc/apt/keyrings/githubcli-archive-keyring.gpg > /dev/null && sudo chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | sudo tee /etc/apt/sources.list.d/github-cli.list > /dev/null && sudo apt update && sudo apt install gh -y';

/** Install command for the OS (and Linux distribution) the app runs on. */
function installSteps(platform: string, distro: string): { os: string; steps: Step[]; note?: string } {
  if (platform === "darwin") return { os: "macOS", steps: [{ label: "Con Homebrew", command: "brew install gh" }] };
  if (platform === "win32")
    return {
      os: "Windows",
      steps: [{ label: "Con winget", command: "winget install --id GitHub.cli" }],
      note: "También sirve `scoop install gh` o `choco install gh`. Después reabrí la app para que encuentre `gh` en el PATH.",
    };
  const d = ` ${distro} `;
  if (/ (debian|ubuntu|linuxmint|pop|raspbian|elementary|zorin) /.test(d)) return { os: "Linux (Debian/Ubuntu)", steps: [{ label: "Repositorio oficial de GitHub CLI", command: APT }] };
  if (/ (fedora|rhel|centos|rocky|almalinux) /.test(d)) return { os: "Linux (Fedora/RHEL)", steps: [{ label: "Con dnf", command: "sudo dnf install gh" }] };
  if (/ (arch|manjaro|endeavouros) /.test(d)) return { os: "Linux (Arch)", steps: [{ label: "Con pacman", command: "sudo pacman -S github-cli" }] };
  if (/ (suse|opensuse|sles) /.test(d)) return { os: "Linux (openSUSE)", steps: [{ label: "Con zypper", command: "sudo zypper install gh" }] };
  if (/ alpine /.test(d)) return { os: "Linux (Alpine)", steps: [{ label: "Con apk", command: "sudo apk add github-cli" }] };
  return { os: "Linux", steps: [], note: "No reconocí la distribución. Seguí la guía oficial para tu sistema." };
}

function CommandStep({ step, onRun }: { step: Step; onRun: (command: string) => void }) {
  return (
    <div className="gh-step">
      <div className="muted small">{step.label}</div>
      <pre className="file-raw">{step.command}</pre>
      <div className="gh-step-actions">
        <button onClick={() => void navigator.clipboard.writeText(step.command)}>Copiar</button>
        <button onClick={() => onRun(step.command)}>Ejecutar en la terminal</button>
      </div>
    </div>
  );
}

function Setup({ state, onRun, onRetry }: { state: GithubState; onRun: (command: string) => void; onRetry: () => void }) {
  const missing = state.status === "missing";
  const install = installSteps(state.platform, state.distro);
  return (
    <div className="detail gh-page">
      <h1>GitHub</h1>
      {missing ? (
        <>
          <p>Esta sección usa la CLI de GitHub (<span className="mono">gh</span>) para ver tus PRs y avisarte cuando se aprueban. No está instalada en este equipo ({install.os}).</p>
          <h2>1. Instalar gh</h2>
          {install.steps.map((s) => <CommandStep key={s.label} step={s} onRun={onRun} />)}
          {install.note && <p className="muted">{install.note}</p>}
          <p><button onClick={() => open("https://github.com/cli/cli#installation")}>Guía oficial de instalación ↗</button></p>
          <h2>2. Iniciar sesión</h2>
        </>
      ) : (
        <>
          <p><span className="mono">gh</span> está instalado pero no tiene una sesión iniciada.</p>
          {state.error && <p className="muted small">{state.error}</p>}
          <h2>Iniciar sesión</h2>
        </>
      )}
      <CommandStep step={{ label: "Elegí GitHub.com y el navegador; la app nunca ve tu token", command: "gh auth login --hostname github.com --web" }} onRun={onRun} />
      <p><button className="primary" onClick={onRetry}>Ya lo hice, reintentar</button></p>
    </div>
  );
}

const ICON_REFRESH = 15;

function ago(ms: number): string {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 60 ? "hace unos segundos" : s < 3600 ? `hace ${Math.round(s / 60)} min` : `hace ${Math.round(s / 3600)} h`;
}

export function GithubView({ state, onRefresh, onTerminal }: { state: GithubState | null; onRefresh: () => void | Promise<unknown>; onTerminal: (command: string, title: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const refresh = () => {
    setBusy(true);
    void Promise.resolve(onRefresh()).finally(() => setBusy(false));
  };
  if (!state || (state.status === "ok" && !state.login)) return <p className="muted pad-page">Consultando GitHub…</p>;
  if (state.status === "missing" || state.status === "unauthenticated") return <Setup state={state} onRun={(c) => onTerminal(c, "gh")} onRetry={onRefresh} />;
  const all = [...state.mine, ...state.review, ...state.merged];
  const selected = all.find((p) => p.id === selectedId) ?? null;
  const select = (p: PrInfo) => setSelectedId((cur) => (cur === p.id ? null : p.id));
  const ready = state.mine.filter((p) => p.decision === "APPROVED" && !p.isDraft);
  return (
    <div className="detail gh-page">
      <div className={`gh-split${selected ? " open" : ""}`}>
        <div className="gh-main">
          <div className="gh-head">
            <h1>GitHub</h1>
            <button className="gh-refresh" onClick={refresh} disabled={busy} title="Consultar GitHub ahora">
              <Icon icon={RefreshCw} size={ICON_REFRESH} className={busy ? "spin" : undefined} /> {busy ? "Actualizando…" : "Actualizar"}
            </button>
          </div>
          <p className="muted">
            Sesión de <span className="mono">{state.login}</span> · actualizado {ago(state.fetchedAt)}. Se consulta cada minuto mientras la app está abierta.
          </p>
          {state.status === "error" && <p className="error">No se pudo actualizar: {state.error}. Se muestran los últimos datos.</p>}
          {ready.length > 0 && <p className="notice">✔ {ready.length} PR{ready.length === 1 ? "" : "s"} aprobado{ready.length === 1 ? "" : "s"} listo{ready.length === 1 ? "" : "s"} para mergear.</p>}
          <Group title="Mis PRs abiertos" prs={state.mine} empty="No tenés PRs abiertos." selectedId={selectedId} onSelect={select} />
          <Group title="Pidieron mi revisión" prs={state.review} empty="Nadie te pidió revisión." showAuthor selectedId={selectedId} onSelect={select} />
          <details className="gh-merged">
            <summary>Mergeados recientemente ({state.merged.length})</summary>
            <ul className="plain pr-list">{state.merged.map((p) => <PrRow key={p.id} pr={p} selected={p.id === selectedId} onSelect={select} />)}</ul>
          </details>
        </div>
        {selected && <PrPanel key={selected.id} pr={selected} login={state.login} onClose={() => setSelectedId(null)} onChanged={() => void onRefresh()} onTerminal={(c, t) => onTerminal(c, t)} />}
      </div>
    </div>
  );
}

/** PRs that need the user's attention: approved ones to merge plus review requests. For the menu badge. */
export const attentionCount = (s: GithubState | null): number =>
  s && s.status !== "missing" && s.status !== "unauthenticated" ? s.mine.filter((p) => p.decision === "APPROVED" && !p.isDraft).length + s.review.length : 0;
