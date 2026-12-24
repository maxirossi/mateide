import { useEffect, useRef, useState } from "react";
import type { PrDetailResult, PrInfo } from "../shared";
import { ConfirmDialog } from "./Dialog";
import { DiffModal } from "./DiffModal";
import { setNoteContext } from "./noteContext";
import { pushToast } from "./Toasts";
import { t } from "../i18n/index.ts";

// Right-hand panel of the GitHub section: what a PR changes, plus what you do with it: approve, merge, or ask Claude Code
// (in a terminal) to review it or to investigate red checks. The app itself never calls a model.

const open = (url: string) => void window.mate.openExternal(url);

/** Single-quotes a value for the shell, so a PR title can never break out of the command that carries it. */
const sh = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;

/** GitHub actions in flight (key = "merge|repo#n"). They outlive the panel: closing it must not cancel or hide the result. */
const inflight = new Set<string>();

/** Runs a GitHub action without blocking the UI: the dialog closes at once and the outcome arrives as a toast. */
function inBackground(key: string, pr: PrInfo, verb: { doing: string; done: string; failed: string }, act: () => Promise<{ ok: boolean; message: string }>, after: () => void, bump: () => void): void {
  if (inflight.has(key)) return;
  inflight.add(key);
  bump();
  const name = `${pr.repo}#${pr.number}`;
  pushToast({ title: `${verb.doing} ${name}…`, body: pr.title, tone: "info" });
  void act()
    .catch((e: unknown) => ({ ok: false, message: String(e instanceof Error ? e.message : e) }))
    .then((r) => {
      inflight.delete(key);
      bump();
      pushToast(r.ok ? { title: `${verb.done} ${name}`, body: pr.title, tone: "ok" } : { title: `${verb.failed} ${name}`, body: r.message, tone: "warn" });
      if (r.ok) after();
    });
}

export function PrPanel({ pr, login, onClose, onChanged, onTerminal }: { pr: PrInfo; login: string | null; onClose: () => void; onChanged: () => void; onTerminal: (command: string, title: string) => void }) {
  const [detail, setDetail] = useState<PrDetailResult | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [merging, setMerging] = useState(false);
  const [diffAt, setDiffAt] = useState<number | null>(null);
  const [, setTick] = useState(0);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const bump = () => { if (alive.current) setTick((n) => n + 1); };
  const mergeBusy = inflight.has(`merge|${pr.repo}#${pr.number}`);
  const approveBusy = inflight.has(`approve|${pr.repo}#${pr.number}`);

  useEffect(() => {
    setNoteContext({ pr: `${pr.repo}#${pr.number}` });
    return () => setNoteContext({ pr: "" });
  }, [pr.repo, pr.number]);
  useEffect(() => {
    let alive = true;
    setDetail(null);
    void window.mate.githubPrDetail(pr.repo, pr.number).then((d) => alive && setDetail(d));
    return () => { alive = false; };
  }, [pr.repo, pr.number]);

  const own = !!login && pr.author === login;
  const canApprove = pr.state === "OPEN" && !pr.isDraft && !own;
  const approveWhy = pr.state !== "OPEN" ? t("El PR no está abierto") : pr.isDraft ? t("Es un draft") : own ? t("GitHub no permite aprobar tus propios PRs") : t("Aprobar en GitHub con tu cuenta");
  const open_ = pr.state === "OPEN" && !pr.isDraft;
  const canMerge = open_ && pr.decision === "APPROVED" && pr.checks === "SUCCESS";
  const checksRed = pr.state === "OPEN" && (pr.checks === "FAILURE" || pr.checks === "ERROR");
  // Opens Claude Code in a terminal with the PR's data and asks it to find out why the checks are red.
  const investigate = () => {
    const branches = detail?.ok ? t(", rama {head} hacia {base}", { head: detail.detail.head, base: detail.detail.base }) : "";
    const prompt = t('El PR {repo}#{number} ("{title}", {url}{branches}) tiene los checks en rojo. Averiguá por qué: usá gh (gh pr checks {number} -R {repo}, gh run view <id> --log-failed) para ver qué check falló y leé el log del fallo. Decime la causa concreta, si es un problema del PR o del entorno (flaky, infra), y proponé el arreglo; no cambies nada todavía.', { repo: pr.repo, number: pr.number, title: pr.title, url: pr.url, branches });
    onTerminal(`claude ${sh(prompt)}`, `checks · ${pr.repo.split("/").pop()}#${pr.number}`);
  };
  const merge = () => {
    setMerging(false);
    inBackground(`merge|${pr.repo}#${pr.number}`, pr, { doing: t("Mergeando"), done: t("PR mergeado"), failed: t("No se pudo mergear") }, () => window.mate.githubPrMerge(pr.repo, pr.number), onChanged, bump);
  };
  // Opens Claude Code in a terminal asking for a review of the PR; nothing is posted to GitHub from here.
  const review = () => {
    const prompt = t('Revisá el PR {repo}#{number} ("{title}", {url}). Usá gh (gh pr view {number} -R {repo}, gh pr diff {number} -R {repo}) para leerlo. Decime los problemas de correctitud, seguridad y tests que veas, ordenados por gravedad. No publiques nada en GitHub.', { repo: pr.repo, number: pr.number, title: pr.title, url: pr.url });
    onTerminal(`claude ${sh(prompt)}`, `review · ${pr.repo.split("/").pop()}#${pr.number}`);
  };
  const approve = () => {
    setConfirming(false);
    inBackground(`approve|${pr.repo}#${pr.number}`, pr, { doing: t("Aprobando"), done: t("PR aprobado"), failed: t("No se pudo aprobar") }, () => window.mate.githubPrApprove(pr.repo, pr.number), onChanged, bump);
  };

  return (
    <aside className="pr-panel" aria-label={t("Detalle de {pr}", { pr: `${pr.repo}#${pr.number}` })}>
      {confirming && (
        <ConfirmDialog title={t("Aprobar PR en GitHub")} confirmLabel={t("Aprobar PR")} onConfirm={approve} onCancel={() => setConfirming(false)}>
          <p className="confirm-pr"><span className="mono">{pr.repo}#{pr.number}</span><br />{pr.title}</p>
          <p className="muted small">{t("Se envía una aprobación a GitHub con tu cuenta (@{login}). No se puede deshacer desde la app.", { login: login ?? "" })}</p>
        </ConfirmDialog>
      )}
      {merging && (
        <ConfirmDialog title={t("Mergear PR en GitHub")} confirmLabel={t("Mergear (squash)")} onConfirm={merge} onCancel={() => setMerging(false)}>
          <p className="confirm-pr"><span className="mono">{pr.repo}#{pr.number}</span><br />{pr.title}</p>
          <p className="muted small">{t("El PR está aprobado y con los checks en verde. Se hace un squash merge con tu cuenta (@{login}) y no se puede deshacer desde la app.", { login: login ?? "" })}</p>
        </ConfirmDialog>
      )}
      {diffAt !== null && detail?.ok && (
        <DiffModal repo={pr.repo} number={pr.number} files={detail.detail.files.map((f) => f.path)} index={diffAt} onIndex={setDiffAt} onClose={() => setDiffAt(null)} />
      )}
      <header className="pr-panel-head">
        <h2>{pr.title}</h2>
        <button onClick={onClose} aria-label={t("Cerrar detalle")}>✕</button>
      </header>
      <p className="mono muted small">{pr.repo}#{pr.number}{pr.author ? ` · ${pr.author}` : ""}</p>
      {detail?.ok && <p className="mono muted small">{detail.detail.head} → {detail.detail.base}</p>}
      <div className="pr-panel-actions">
        <button className="primary" disabled={!canApprove || approveBusy} title={approveWhy} onClick={() => setConfirming(true)}>{approveBusy ? t("Aprobando…") : t("Aprobar")}</button>
        <button disabled={pr.state !== "OPEN"} title={t("Abre una terminal con Claude Code y le pide revisar este PR (no publica nada)")} onClick={review}>{t("Revisar con Claude")}</button>
        {canMerge && <button className="primary" disabled={mergeBusy} onClick={() => setMerging(true)} title={t("Aprobado y con los checks en verde: squash merge")}>{mergeBusy ? t("Mergeando…") : t("Mergear")}</button>}
        {checksRed && <button className="pr-danger" onClick={investigate} title={t("Abre una terminal con Claude y le pasa este PR para que revise por qué fallan los checks")}>{t("Revisar checks ✗")}</button>}
        <button onClick={() => open(pr.url)} title={t("Abrir en GitHub")}>GitHub</button>
      </div>
      <h3>{t("Archivos modificados")}{detail?.ok ? ` (${detail.detail.changedFiles})` : ""}</h3>
      {detail === null ? <p className="muted small">{t("Consultando GitHub…")}</p> : !detail.ok ? <p className="error small">{detail.message}</p> : (
        <>
          <p className="small"><span className="pr-add">+{detail.detail.additions}</span> <span className="pr-del">−{detail.detail.deletions}</span></p>
          <ul className="plain pr-files">
            {detail.detail.files.map((f, i) => (
              <li key={f.path}><button className="pr-file" title={t("Ver los cambios de {path}", { path: f.path })} onClick={() => setDiffAt(i)}><span className="pr-file-path mono">{f.path}</span><span className="small"><span className="pr-add">+{f.additions}</span> <span className="pr-del">−{f.deletions}</span></span></button></li>
            ))}
          </ul>
          {detail.detail.truncated && <p className="muted small">{t("Se muestran los primeros {n} archivos.", { n: detail.detail.files.length })}</p>}
        </>
      )}
    </aside>
  );
}
