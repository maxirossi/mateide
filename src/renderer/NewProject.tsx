// New project wizard: information, template, AI, agents, review. The main process validates and writes.
import { useEffect, useState } from "react";
import { CATALOG, permissionsFor, PRESETS, selectAgents, type PresetId } from "../project/catalog.ts";
import type { NewProjectRequest, Preview } from "../project/initializer.ts";
import { TEMPLATES } from "../project/templates.ts";
import { t } from "../i18n/index.ts";
import { useLang } from "../i18n/useLang.ts";
import { AppSelect } from "./AppSelect";
import { Dialog } from "./Dialog";
import { firstModel, ProviderCards, useProviders, type ProviderChoice } from "./ProviderCards";
import { defaultAIConfig, PROVIDER_NAMES } from "../autonomous/providers/config.ts";

export const OPEN_NEW_PROJECT_EVENT = "mate:new-project";
export const newProject = () => window.dispatchEvent(new Event(OPEN_NEW_PROJECT_EVENT));

const STEPS = ["Información", "Plantilla", "IA", "Agentes", "Revisar"] as const;

const initial: NewProjectRequest = {
  name: "", description: "", parent: "", template: "python-cli", git: true, branch: "main", agents: [], model: null,
  numCtx: 4096, profile: "standard", instructions: true, conventions: true, includeAgents: true,
};

export function NewProjectWizard({ onClose, onCreated }: { onClose: () => void; onCreated: (path: string, open: boolean) => void }) {
  useLang();
  const [step, setStep] = useState(0);
  const [req, setReq] = useState<NewProjectRequest>(initial);
  const [open, setOpen] = useState(true);
  const [autonomous, setAutonomous] = useState(true);
  const [preset, setPreset] = useState<PresetId>("minimal");
  const { cards, busy: probing, refresh } = useProviders();
  const [choice, setChoice] = useState<ProviderChoice>({ provider: null, model: "" });
  const [touched, setTouched] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<NewProjectRequest>) => {
    setReq((r) => ({ ...r, ...patch }));
    setError(null);
  };

  // Ollama stays the starting choice when it is ready: an external service is never preselected.
  useEffect(() => {
    const local = cards?.find((c) => c.id === "ollama" && c.state === "AVAILABLE");
    if (!touched && local) setChoice({ provider: "ollama", model: firstModel(local) });
  }, [cards, touched]);

  useEffect(() => {
    set({ ai: choice.provider && choice.model ? defaultAIConfig(choice.provider, choice.model, preset === "custom" ? "minimal" : preset) : null, model: choice.provider === "ollama" ? choice.model : null });
  }, [choice, preset]);

  useEffect(() => {
    let alive = true;
    void window.mate.projectPreview(req).then((p) => alive && setPreview(p));
    return () => {
      alive = false;
    };
  }, [req]);

  const next = () => {
    if (step === 0 && preview && !preview.ok) return setError(preview.error);
    setStep(step + 1);
  };

  const create = async () => {
    setBusy(true);
    const res = await window.mate.projectCreate(req, autonomous);
    if (res.ok && choice.provider === "claude-code") await window.mate.providersAuthorize(res.destination, "claude-code");
    setBusy(false);
    if (!res.ok) return setError(res.error);
    onCreated(res.destination, open);
  };

  const toggleAgent = (id: string) => {
    setPreset("custom");
    set({ agents: req.agents.includes(id) ? req.agents.filter((a) => a !== id) : [...req.agents, id] });
  };
  const choosePreset = (id: PresetId) => {
    setPreset(id);
    if (id !== "custom") set({ agents: [...PRESETS[id].extra] });
  };

  const check = (label: string, value: boolean, change: (v: boolean) => void) => (
    <label className="wiz-check">
      <input type="checkbox" checked={value} onChange={(e) => change(e.target.checked)} />
      <span>{label}</span>
    </label>
  );
  const chosen = selectAgents(req.agents);
  const template = TEMPLATES.find((x) => x.id === req.template)!;

  return (
    <Dialog title={t("Nuevo proyecto")} onClose={onClose}>
      <ol className="wiz-steps">
        {STEPS.map((s, i) => (
          <li key={s} className={i === step ? "active" : i < step ? "done" : ""}>{i + 1}. {t(s)}</li>
        ))}
      </ol>

      {step === 0 && (
        <div className="wiz-form">
          <label>{t("Nombre del proyecto")}<input autoFocus value={req.name} onChange={(e) => set({ name: e.target.value })} placeholder="my-calculator" /></label>
          <label>{t("Descripción")}<textarea rows={2} maxLength={500} value={req.description} onChange={(e) => set({ description: e.target.value })} /></label>
          <label>{t("Carpeta contenedora")}
            <span className="auto-row">
              <input className="wiz-grow mono" value={req.parent} onChange={(e) => set({ parent: e.target.value })} />
              <button onClick={() => void window.mate.projectPickParent().then((p) => p && set({ parent: p }))}>{t("Elegir…")}</button>
            </span>
          </label>
          <p className="muted small">{t("Se va a crear en: {path}", { path: req.parent && req.name ? `${req.parent.replace(/[\\/]$/, "")}/${req.name}` : "—" })}</p>
          {check(t("Iniciar un repositorio Git"), req.git, (git) => set({ git }))}
          {req.git && <label>{t("Rama principal")}<input value={req.branch} onChange={(e) => set({ branch: e.target.value })} /></label>}
          {check(t("Abrir el proyecto al crearlo"), open, setOpen)}
        </div>
      )}

      {step === 1 && (
        <div className="wiz-grid">
          {TEMPLATES.map((x) => (
            <button key={x.id} className={`wiz-card ${x.id === req.template ? "active" : ""}`} aria-pressed={x.id === req.template} onClick={() => set({ template: x.id })}>
              <b>{x.name}</b>
              <span className="muted small">{x.description}</span>
              <span className="muted small mono">{Object.keys(x.files).join(" · ")}</span>
            </button>
          ))}
        </div>
      )}

      {step === 2 && (
        <div className="wiz-form">
          <ProviderCards cards={cards} busy={probing} refresh={refresh} allowNone value={choice} onChange={(v) => { setTouched(true); setChoice(v); }} />
          {choice.provider === "ollama" && (
            <label>{t("Contexto")}
              <AppSelect value={String(req.numCtx)} onChange={(v) => set({ numCtx: Number(v) })} aria-label={t("Contexto")}>
                {["4096", "8192", "16384"].map((n) => <option key={n} value={n}>{t("Contexto {n}", { n })}</option>)}
              </AppSelect>
            </label>
          )}
          {choice.provider === "claude-code" && <p className="muted small">{t("Al crear el proyecto, MateIDE va a pedir autorización para enviar esta carpeta a Claude.")}</p>}
          <label>{t("Perfil de ejecución")}
            <AppSelect value={req.profile} onChange={(v) => set({ profile: v as NewProjectRequest["profile"] })} aria-label={t("Perfil de ejecución")}>
              <option value="standard">{t("Estándar (3 intentos por tarea)")}</option>
              <option value="extended">{t("Extendido (5 intentos por tarea, más presupuesto)")}</option>
            </AppSelect>
          </label>
          {check(t("Activar Autonomous Mode (experimental, para toda la app)"), autonomous, setAutonomous)}
          {check(t("Incluir los agentes de MateIDE"), req.includeAgents, (includeAgents) => set({ includeAgents }))}
          {check(t("Incluir instrucciones del proyecto (AGENTS.md)"), req.instructions, (instructions) => set({ instructions }))}
          {check(t("Incluir convenciones de desarrollo"), req.conventions, (conventions) => set({ conventions }))}
        </div>
      )}

      {step === 3 && (
        <>
          <div className="auto-row">
            {[...Object.entries(PRESETS).map(([id, p]) => [id, p.name]), ["custom", "Custom"]].map(([id, name]) => (
              <button key={id} className={preset === id ? "auto-start" : ""} aria-pressed={preset === id} onClick={() => choosePreset(id as PresetId)}>{name}</button>
            ))}
          </div>
          <div className="wiz-agents">
            {CATALOG.map((a) => (
              <label key={a.id} className="wiz-agent">
                <input type="checkbox" checked={chosen.includes(a.id)} disabled={a.category === "core"} onChange={() => toggleAgent(a.id)} />
                <span>
                  <b>{a.displayName}</b> <span className="badge">{a.role}</span>
                  <span className="muted small wiz-block">{a.description}</span>
                  <span className="muted small wiz-block mono">{t("Herramientas")}: {a.tools.join(", ")}</span>
                  <span className="muted small wiz-block mono">{t("Modelo")}: {a.role === "orchestrator" ? t("sin modelo (código)") : (choice.model || "—")} · {t("Permisos")}: {permissionsFor(a).join(", ") || "—"}</span>
                </span>
              </label>
            ))}
          </div>
        </>
      )}

      {step === 4 && (
        <div className="wiz-form">
          {preview && !preview.ok ? (
            <p className="error">{preview.error}</p>
          ) : (
            <>
              <p><b>{t("Ubicación")}:</b> <span className="mono auto-wrap">{preview?.ok ? preview.destination : "—"}</span></p>
              <p><b>{t("Plantilla")}:</b> {template.name}</p>
              <p><b>Git:</b> {req.git ? t("sí, rama {branch}, sin commits", { branch: req.branch }) : t("no")}</p>
              <p><b>{t("Agentes")}:</b> {chosen.join(", ")}</p>
              <p><b>IA:</b> {choice.provider ? `${PROVIDER_NAMES[choice.provider]} · ${choice.model}` : t("Sin proveedor de IA")} · {req.profile}</p>
              <p><b>{t("Archivos a crear")}:</b></p>
              <pre className="wiz-files mono">{preview?.ok ? preview.files.join("\n") : ""}</pre>
              <p className="muted small">{t("No se instala nada, no se ejecuta código, no se hacen commits y no se concede ningún permiso de ejecución.")}</p>
            </>
          )}
        </div>
      )}

      {error && <p className="error">{error}</p>}
      <div className="dialog-actions">
        <button onClick={onClose}>{t("Cancelar")}</button>
        {step > 0 && <button onClick={() => setStep(step - 1)}>{t("Atrás")}</button>}
        {step < STEPS.length - 1 ? (
          <button className="primary" disabled={step === 0 && (!req.name || !req.parent)} onClick={next}>{t("Siguiente")}</button>
        ) : (
          <button className="primary" disabled={busy || !preview?.ok} onClick={() => void create()}>{t("Crear proyecto")}</button>
        )}
      </div>
    </Dialog>
  );
}
