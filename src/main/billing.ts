// Electron side of the billing policy: where the confirmation is kept, the question only the person can answer, and IPC.
import { app, BrowserWindow, dialog, ipcMain } from "electron";
import { homedir } from "node:os";
import { join } from "node:path";
import { configureClaudeBilling, claudeBilling, type BillingReport } from "../billing/claudeBillingPolicy.ts";
import { claudeGate, setBillingPrompt } from "../billing/claudeGate.ts";
import { t } from "../i18n/index.ts";
import { fromApp } from "./autonomous";
import { childEnv, resolveTool, shellVariables } from "./env";
import { installNative, nativeState } from "../claudeNative/project.ts";

async function confirmDialog(report: BillingReport): Promise<boolean> {
  const options: Electron.MessageBoxOptions = {
    type: "warning",
    title: t("Confirmar facturación de Claude"),
    message: t("¿Tenés los créditos de uso (Usage credits) desactivados en tu cuenta?"),
    detail: t("Plan detectado: {plan}. MateIDE no puede comprobar los créditos desde la CLI. Revisalo en claude.ai, en Ajustes, Uso: créditos desactivados y sin recarga automática. Si están activados, al agotar el plan se te puede cobrar.", { plan: report.plan ?? "?" }),
    buttons: [t("Cancelar"), t("Confirmo que están desactivados")],
    defaultId: 0,
    cancelId: 0,
  };
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  return (win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options)).response === 1;
}

/** Before MateIDE types `claude …` into a terminal. Returns why not, or null. */
export async function managedClaude(cwd: string): Promise<string | null> {
  const shell = await shellVariables();
  if (!shell) return t("No se pudo leer el entorno de tu shell, así que no se puede comprobar la facturación.");
  const gate = await claudeGate(cwd || homedir(), shell);
  return gate.ok ? null : gate.error;
}

export function registerBilling(): void {
  configureClaudeBilling({ file: join(app.getPath("userData"), "billing", "claude.json") });
  setBillingPrompt(confirmDialog);
  const handle = (channel: string, fn: (cwd: string) => unknown) =>
    ipcMain.handle(channel, (e, cwd) => {
      if (!fromApp(e)) throw new Error("Refused.");
      return fn(typeof cwd === "string" && cwd ? cwd : homedir());
    });
  // Looking never asks anything; confirming always goes through the native dialog.
  handle("billing:status", async (cwd) => {
    const shell = await shellVariables();
    return claudeBilling().inspect({ executable: resolveTool("claude"), env: childEnv(shell ?? {}), cwd });
  });
  handle("billing:confirm", async (cwd) => (await claudeGate(cwd, (await shellVariables()) ?? {})).report);
  handle("billing:revoke", () => claudeBilling().revoke());
  handle("native:state", (cwd) => nativeState(cwd));
  handle("native:install", (cwd) => {
    try {
      return installNative(cwd, join(app.getAppPath(), "resources", "claude-native"));
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });
}
