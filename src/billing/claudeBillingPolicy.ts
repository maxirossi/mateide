// The one gate every Claude process started by MateIDE goes through: subscription only, never a paid fallback.
// Fail closed: anything that cannot be established blocks. No credential file is read and no value is ever kept or shown,
// only variable names, setting names and a hash that identifies the account.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const BILLING_MODE = "subscription-only";

export type BillingBlockCode = "not_installed" | "not_signed_in" | "not_claude_ai" | "not_first_party" | "no_subscription" | "credential_env" | "settings_override" | "unknown" | "unconfirmed";
export interface BillingBlock { code: BillingBlockCode; detail: string }

export interface BillingReport {
  mode: typeof BILLING_MODE;
  allowed: boolean;
  blocks: BillingBlock[];
  plan: string | null;
  authentication: "claude.ai" | null;
  apiKey: "not_detected" | "detected";
  /** Never "verified": the CLI cannot tell, only the person can. */
  usageCredits: "user_confirmed_disabled" | "unconfirmed";
  confirmedAt: string | null;
  fingerprint: string | null;
}

/** Variables that send requests, or their bill, somewhere other than the signed-in subscription. */
const CREDENTIAL_ENV = /^(ANTHROPIC_(API_KEY|AUTH_TOKEN|[A-Z_]*BASE_URL|PROFILE|FEDERATION_[A-Z_]+|ORGANIZATION_ID|CONFIG_DIR|CUSTOM_HEADERS|FOUNDRY_[A-Z_]+)|CLAUDE_CODE_(USE_(BEDROCK|VERTEX|FOUNDRY|ANTHROPIC_AWS|GATEWAY|MANTLE)|SKIP_[A-Z_]+_AUTH|OAUTH_[A-Z_]+|API_KEY_[A-Z_]+)|AWS_BEARER_TOKEN_BEDROCK)$/;
const SETTING_KEYS = ["apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "gcpAuthRefresh"];
const SUBSCRIPTIONS: Record<string, string> = { pro: "Pro", max: "Max", team: "Team" };

export const credentialVariables = (env: Record<string, string | undefined>): string[] => Object.keys(env).filter((name) => CREDENTIAL_ENV.test(name) && env[name] !== "").sort();

export class BillingError extends Error {
  report: BillingReport;
  constructor(report: BillingReport) {
    super(`Claude billing policy (${BILLING_MODE}): ${report.blocks.map((b) => b.detail).join(" ")}`);
    this.report = report;
  }
}

export interface BillingCheck {
  executable: string | null;
  /** The environment the child process will really get. */
  env: Record<string, string | undefined>;
  cwd: string;
}

export interface BillingOptions {
  /** Where the confirmation is kept: MateIDE's own data folder. Without it nothing can be confirmed. */
  file?: string | null;
  home?: string;
  managedSettings?: string;
}

interface Confirmation { fingerprint: string; confirmedAt: string }

const authStatus = (executable: string, env: Record<string, string | undefined>, cwd: string) =>
  new Promise<Record<string, unknown> | null>((resolve) => {
    execFile(executable, ["auth", "status"], { cwd, env: env as NodeJS.ProcessEnv, timeout: 20_000, maxBuffer: 1_000_000 }, (_error, stdout) => {
      try {
        const data: unknown = JSON.parse(stdout);
        resolve(data && typeof data === "object" ? (data as Record<string, unknown>) : null);
      } catch {
        resolve(null);
      }
    });
  });

export class ClaudeBillingPolicy {
  private file: string | null;
  private home: string;
  private managed: string;
  constructor(options: BillingOptions = {}) {
    this.file = options.file ?? null;
    this.home = options.home ?? homedir();
    this.managed = options.managedSettings ?? "/etc/claude-code/managed-settings.json";
  }

  private confirmation(): Confirmation | null {
    if (!this.file || !existsSync(this.file)) return null;
    try {
      const data = JSON.parse(readFileSync(this.file, "utf8")) as Partial<Confirmation>;
      return typeof data.fingerprint === "string" && typeof data.confirmedAt === "string" ? (data as Confirmation) : null;
    } catch {
      return null;
    }
  }

  /** The person states that usage credits are off for this account. */
  confirm(fingerprint: string): boolean {
    if (!this.file || !/^[0-9a-f]{64}$/.test(fingerprint)) return false;
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(`${this.file}.tmp`, JSON.stringify({ fingerprint, confirmedAt: new Date().toISOString() } satisfies Confirmation), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
    return true;
  }

  revoke(): void {
    if (this.file) rmSync(this.file, { force: true });
  }

  /** Names of settings, in any scope Claude Code reads, that can move the bill elsewhere. */
  private settingsBlocks(cwd: string, env: Record<string, string | undefined>): BillingBlock[] {
    const user = env.CLAUDE_CONFIG_DIR || join(this.home, ".claude");
    const files = [join(user, "settings.json"), join(user, "settings.local.json"), join(cwd, ".claude", "settings.json"), join(cwd, ".claude", "settings.local.json"), this.managed];
    return files.filter(existsSync).flatMap((file): BillingBlock[] => {
      try {
        const data = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
        const found = [...SETTING_KEYS.filter((k) => data[k] !== undefined), ...credentialVariables((data.env ?? {}) as Record<string, string>).map((n) => `env.${n}`)];
        return found.length ? [{ code: "settings_override", detail: `${file} sets ${found.join(", ")}.` }] : [];
      } catch {
        return [{ code: "unknown", detail: `${file} cannot be read as JSON.` }];
      }
    });
  }

  /** `claude auth status` and a few local reads. No inference. */
  async inspect(check: BillingCheck): Promise<BillingReport> {
    const blocks: BillingBlock[] = [];
    const variables = credentialVariables(check.env);
    if (variables.length) blocks.push({ code: "credential_env", detail: `The environment has ${variables.join(", ")}.` });
    blocks.push(...this.settingsBlocks(check.cwd, check.env));
    let plan: string | null = null;
    let authentication: BillingReport["authentication"] = null;
    let fingerprint: string | null = null;
    let apiKey: BillingReport["apiKey"] = variables.some((n) => /API_KEY|AUTH_TOKEN/.test(n)) || blocks.some((b) => b.detail.includes("apiKeyHelper")) ? "detected" : "not_detected";

    if (!check.executable) blocks.push({ code: "not_installed", detail: "Claude Code is not installed." });
    else {
      const account = await authStatus(check.executable, check.env, check.cwd);
      const text = (key: string) => (typeof account?.[key] === "string" ? (account[key] as string) : "");
      if (!account) blocks.push({ code: "unknown", detail: "`claude auth status` did not answer as expected." });
      else if (account.loggedIn !== true) blocks.push({ code: "not_signed_in", detail: "Claude Code is not signed in." });
      else {
        if (text("authMethod") === "claude.ai") authentication = "claude.ai";
        else blocks.push({ code: "not_claude_ai", detail: "The session is not a claude.ai subscription session." });
        if (text("apiProvider") !== "firstParty") blocks.push({ code: "not_first_party", detail: "The provider is not Anthropic's own (firstParty)." });
        if (text("apiKeySource") && text("apiKeySource") !== "none") {
          apiKey = "detected";
          blocks.push({ code: "credential_env", detail: "Claude Code reports an API key source." });
        }
        const type = text("subscriptionType").toLowerCase();
        if (SUBSCRIPTIONS[type]) plan = `${SUBSCRIPTIONS[type]}${/(\d+x)$/i.test(text("planTier")) ? ` ${/(\d+x)$/i.exec(text("planTier"))![1]}` : ""}`;
        else blocks.push({ code: "no_subscription", detail: "No Pro, Max or Team subscription was reported." });
        if (text("email") || text("orgId")) {
          fingerprint = createHash("sha256").update(JSON.stringify(["authMethod", "apiProvider", "email", "orgId", "subscriptionType", "planTier", "configDirectory"].map(text))).digest("hex");
        } else blocks.push({ code: "unknown", detail: "The account cannot be identified." });
      }
    }

    // A confirmation belongs to one account and one configuration: any other one erases it.
    let saved = this.confirmation();
    if (saved && ((fingerprint && saved.fingerprint !== fingerprint) || blocks.some((b) => b.code === "credential_env" || b.code === "settings_override" || b.code === "not_claude_ai"))) {
      this.revoke();
      saved = null;
    }
    const confirmed = !!saved && saved.fingerprint === fingerprint;
    if (!confirmed) blocks.push({ code: "unconfirmed", detail: "You have not confirmed that usage credits are turned off for this account." });
    return { mode: BILLING_MODE, allowed: !blocks.length, blocks, plan, authentication, apiKey, usageCredits: confirmed ? "user_confirmed_disabled" : "unconfirmed", confirmedAt: confirmed ? saved!.confirmedAt : null, fingerprint };
  }

  async assert(check: BillingCheck): Promise<BillingReport> {
    const report = await this.inspect(check);
    if (!report.allowed) throw new BillingError(report);
    return report;
  }
}

let current = new ClaudeBillingPolicy(); // no file: nothing is confirmed, so nothing runs until the app configures it
export const claudeBilling = () => current;
export const configureClaudeBilling = (options: BillingOptions) => (current = new ClaudeBillingPolicy(options));
