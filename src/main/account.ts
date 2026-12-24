import { execFile } from "node:child_process";
import { delimiter } from "node:path";
import type { ClaudeAccount } from "../shared";
import { resolveClaude, searchDirs } from "./assistant";

// Which account Claude Code is signed in with. Asked to the CLI itself (`claude auth status`), so no credential file is read;
// only the fields shown on screen leave this process.

export function claudeAccount(): Promise<ClaudeAccount | null> {
  const claude = resolveClaude();
  if (!claude) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(claude, ["auth", "status", "--json"], { timeout: 8000, encoding: "utf8", env: { ...process.env, PATH: searchDirs().join(delimiter) } }, (_error, stdout) => {
      try {
        // Signed out exits with an error code but still prints its JSON.
        const s = JSON.parse(stdout);
        const text = (v: unknown) => (typeof v === "string" && v ? v : null);
        resolve({ loggedIn: s.loggedIn === true, email: text(s.email), org: text(s.orgName), plan: text(s.subscriptionType), method: text(s.authMethod) });
      } catch {
        resolve(null); // an older CLI without this command: show nothing rather than guess
      }
    });
  });
}
