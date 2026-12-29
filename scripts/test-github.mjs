// Tests of which gh account a repository is shown with.
// Run: node scripts/test-github.mjs
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const out = join(process.cwd(), "node_modules", ".cache", "mateide-github-test", "ghAccount.mjs");
await build({ entryPoints: [join(process.cwd(), "src/main/ghAccount.ts")], bundle: true, platform: "node", format: "esm", outfile: out, logLevel: "silent" });
const G = await import(pathToFileURL(out).href);

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log(`ok  ${name}`); };
const two = { logins: ["work", "Personal"], active: "work" };
const access = (map) => async (login) => map[login] ?? "none";

await t("reads every usable account and the active one", () => {
  const text = `github.com
  ✓ Logged in to github.com account Personal (keyring)
  - Active account: false
  X Failed to log in to github.com account broken (keyring)
  - Active account: false
  ✓ Logged in to github.com account work (keyring)
  - Active account: true
`;
  assert.deepEqual(G.parseAccounts(text), { logins: ["Personal", "work"], active: "work" });
  assert.deepEqual(G.parseAccounts("You are not logged into any GitHub hosts."), { logins: [], active: null });
});
await t("understands https, ssh and host alias remotes", () => {
  for (const url of ["https://github.com/me/app", "https://github.com/me/app.git\n", "git@github.com:me/app.git", "git@github-personal:me/app.git", "git@github.com-work:me/app", "ssh://git@github.com/me/app.git"]) {
    assert.deepEqual(G.githubRepo(url), { owner: "me", name: "app" }, url);
  }
  for (const url of ["", "git@gitlab.com:me/app.git", "/srv/repos/app.git"]) assert.equal(G.githubRepo(url), null, url);
});
await t("the owner of the repository wins over the active account", async () => {
  assert.deepEqual(await G.pickAccount(two, "personal", access({ work: "push" })), { login: "Personal", sure: true });
});
await t("otherwise who can push, then who can read, preferring the active one", async () => {
  assert.equal((await G.pickAccount(two, "org", access({ work: "read", Personal: "push" }))).login, "Personal");
  assert.equal((await G.pickAccount(two, "org", access({ work: "push", Personal: "push" }))).login, "work");
  assert.equal((await G.pickAccount(two, "org", access({ Personal: "read" }))).login, "Personal");
});
await t("with nothing learnt it keeps the active account and does not remember it", async () => {
  assert.deepEqual(await G.pickAccount(two, "org", access({})), { login: "work", sure: false });
  assert.deepEqual(await G.pickAccount(two, null, access({})), { login: "work", sure: true });
});
console.log(`\n${n} passed`);
