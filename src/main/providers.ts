// Electron side of the AI providers: detection, the settings of a project and the authorization to use an external
// service. Detection runs no inference. Only a native dialog, answered by the person, can authorize a folder.
import { app, BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from "electron";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClaudeCodeProvider, CLAUDE_MODELS } from "../autonomous/providers/claude-cli.ts";
import { EXTERNAL_PROVIDERS, PROVIDER_NAMES, sanitizeAIConfig, type AIConfig } from "../autonomous/providers/config.ts";
import { ConsentStore } from "../autonomous/providers/consent.ts";
import { OllamaExecutionProvider } from "../autonomous/providers/ollama-execution.ts";
import type { AIModel, ProviderStatus } from "../autonomous/providers/types.ts";
import type { ProviderId } from "../autonomous/types.ts";
import { t } from "../i18n/index.ts";
import { fromApp } from "./autonomous";
import { projectRegistry } from "./projects";

export type ProviderCard = ProviderStatus & { models: AIModel[] };
export interface ProjectAI { isProject: boolean; config: AIConfig | null; authorized: ProviderId[] }

let store: ConsentStore | null = null;
export const consent = () => (store ??= new ConsentStore(join(app.getPath("userData"), "autonomous", "consent.json")));

const real = (path: unknown): string | null => {
  if (typeof path !== "string" || !path || path.length > 4096) return null;
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
};

async function cards(): Promise<ProviderCard[]> {
  const claude = new ClaudeCodeProvider();
  const ollama = new OllamaExecutionProvider();
  const [c, o] = await Promise.all([claude.detect(), ollama.detect()]);
  return [
    { ...c, models: CLAUDE_MODELS },
    { ...o, models: o.state === "UNAVAILABLE" ? [] : await ollama.listModels().catch(() => []) },
  ];
}

function projectAI(path: unknown): ProjectAI {
  const root = real(path);
  if (!root) return { isProject: false, config: null, authorized: [] };
  const record = projectRegistry().get(root);
  return { isProject: !!record, config: record?.ai ?? null, authorized: EXTERNAL_PROVIDERS.filter((p) => consent().has(p, root)) };
}

function saveProjectAI(path: unknown, raw: unknown): boolean {
  const root = real(path);
  const record = root ? projectRegistry().get(root) : null;
  const config = sanitizeAIConfig(raw);
  if (!root || !record || !config) return false;
  projectRegistry().save({ ...record, ai: config, model: config.defaultProvider === "ollama" ? config.defaultModel : record.model });
  // The copy in the project is for people and version control; the record above is the one MateIDE obeys.
  const file = join(root, ".mateide", "project.json");
  if (existsSync(file)) {
    try {
      writeFileSync(file, `${JSON.stringify({ ...(JSON.parse(readFileSync(file, "utf8")) as object), ai: config }, null, 2)}\n`);
    } catch {
      /* an unreadable file is left as it is */
    }
  }
  return true;
}

async function authorize(e: IpcMainInvokeEvent, path: unknown, provider: unknown): Promise<boolean> {
  const root = real(path);
  const id = EXTERNAL_PROVIDERS.find((p) => p === provider);
  if (!root || !id) return false;
  if (consent().has(id, root)) return true;
  const options: Electron.MessageBoxOptions = {
    type: "warning",
    title: t("Autorizar un servicio externo"),
    message: t("¿Permitir que {provider} trabaje en esta carpeta?", { provider: PROVIDER_NAMES[id] }),
    detail: `${root}\n\n${t("El pedido y el código de esta carpeta se envían a un servicio externo a través de la CLI instalada, con tu cuenta. Consume tu suscripción o tu saldo.")}`,
    buttons: [t("Cancelar"), t("Autorizar")],
    defaultId: 0,
    cancelId: 0,
  };
  const win = BrowserWindow.fromWebContents(e.sender);
  const answer = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
  if (answer.response !== 1) return false;
  consent().grant(id, root);
  return true;
}

export function registerProviders(): void {
  const handle = (channel: string, fn: (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown) =>
    ipcMain.handle(channel, (e, ...args) => {
      if (!fromApp(e)) throw new Error("Refused.");
      return fn(e, ...args);
    });
  handle("providers:status", () => cards());
  handle("providers:project", (_e, path) => projectAI(path));
  handle("providers:save", (_e, path, config) => saveProjectAI(path, config));
  handle("providers:authorize", (e, path, provider) => authorize(e, path, provider));
  handle("providers:revoke", (_e, path, provider) => {
    const root = real(path);
    const id = EXTERNAL_PROVIDERS.find((p) => p === provider);
    if (root && id) consent().revoke(id, root);
    return !!(root && id);
  });
}
