// Which of the accounts logged in to `gh` a repository belongs to. No Electron and no processes here: it is unit tested.

export interface GhAccounts {
  logins: string[];
  active: string | null;
}

/** Reads the text of `gh auth status`; a broken session is not listed. */
export function parseAccounts(text: string): GhAccounts {
  const logins: string[] = [];
  let active: string | null = null;
  let last: string | null = null;
  for (const line of text.split("\n")) {
    const logged = /Logged in to github\.com (?:account|as) (\S+)/.exec(line);
    if (logged) {
      last = logged[1];
      if (!logins.includes(last)) logins.push(last);
    } else if (/Failed to log in/.test(line)) last = null;
    else if (last && /Active account: true/.test(line)) active = last;
  }
  return { logins, active: active ?? logins[0] ?? null };
}

/** Owner and name of a GitHub remote, including SSH host aliases such as `github.com-work`. */
export function githubRepo(url: string): { owner: string; name: string } | null {
  const m = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?github[A-Za-z0-9._-]*(?::\d+)?[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? { owner: m[1], name: m[2] } : null;
}

export type Access = "push" | "read" | "none";

/**
 * The owner of the repository wins; otherwise whoever can push to it, then whoever can read it, preferring the active account.
 * `sure` is false when nothing was learnt (offline, no access at all), so the answer is not worth remembering.
 */
export async function pickAccount(accounts: GhAccounts, owner: string | null, access: (login: string) => Promise<Access>): Promise<{ login: string | null; sure: boolean }> {
  const { logins, active } = accounts;
  if (!owner || logins.length < 2) return { login: active, sure: true };
  const own = logins.find((l) => l.toLowerCase() === owner.toLowerCase());
  if (own) return { login: own, sure: true };
  const ordered = [...logins].sort((a, b) => Number(b === active) - Number(a === active));
  const found: Access[] = [];
  for (const login of ordered) found.push(await access(login));
  const best = found.includes("push") ? "push" : found.includes("read") ? "read" : null;
  return best ? { login: ordered[found.indexOf(best)], sure: true } : { login: active, sure: false };
}
