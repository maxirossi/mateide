// The entry point for the app: every Claude process MateIDE starts asks here first. No Electron imports, so the modules
// that use it stay testable; the window that asks the person is plugged in by the main process.
import { childEnv, resolveTool } from "../main/env.ts";
import { claudeBilling, type BillingReport } from "./claudeBillingPolicy.ts";

type Ask = (report: BillingReport) => Promise<boolean>;
let ask: Ask = async () => false;
export const setBillingPrompt = (fn: Ask) => (ask = fn);

export type Gate = { ok: true; env: Record<string, string>; report: BillingReport } | { ok: false; error: string; report: BillingReport };

/** `extraEnv`: variables the process will get from somewhere else (the person's interactive shell, in a terminal). */
export async function claudeGate(cwd: string, extraEnv: Record<string, string> = {}): Promise<Gate> {
  const env = childEnv(extraEnv);
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  const check = { executable: resolveTool("claude"), env, cwd };
  let report = await claudeBilling().inspect(check);
  // Only the confirmation is missing: the one thing a person can settle on the spot.
  if (report.blocks.length === 1 && report.blocks[0].code === "unconfirmed" && report.fingerprint && (await ask(report))) {
    claudeBilling().confirm(report.fingerprint);
    report = await claudeBilling().inspect(check);
  }
  return report.allowed ? { ok: true, env, report } : { ok: false, error: report.blocks.map((b) => b.detail).join(" "), report };
}

/** Claude commands MateIDE types into a terminal that would reach the model. Signing in and asking the version do not. */
export const isManagedClaudeCommand = (command: string | undefined): boolean =>
  !!command && /^\s*claude(\s|$)/.test(command) && !/^\s*claude\s+(auth|--version|-v|--help|-h|update|doctor)(\s|$)/.test(command);

/** What is typed instead of a refused command: the reason, as one inert line. */
export const refusalCommand = (error: string): string => {
  const safe = `MateIDE no abrio Claude (subscription-only). ${error}`.replace(/['"`$\\\r\n;&|<>%!^()]/g, " ").slice(0, 600);
  return `echo '${safe}'`;
};
