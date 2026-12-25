// Tests of opening a folder from the command line.
// Run: node scripts/test-open.mjs
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const out = join(process.cwd(), "node_modules", ".cache", "mateide-open-test", "openArgs.mjs");
await build({ entryPoints: [join(process.cwd(), "src/main/openArgs.ts")], bundle: true, platform: "node", format: "esm", outfile: out, logLevel: "silent" });
const { folderArg } = await import(pathToFileURL(out).href);

const base = mkdtempSync(join(tmpdir(), "mateide-open-"));
const repo = join(base, "my repo");
mkdirSync(repo);
writeFileSync(join(base, "file.txt"), "x");

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok  ${name}`); };

t("an installed app takes the folder, relative to where it was launched", () => {
  assert.equal(folderArg(["mateide", "my repo"], base, false), repo);
  assert.equal(folderArg(["mateide", "--no-sandbox", `${repo}/`], "/", false), repo);
  assert.equal(folderArg(["mateide", "."], repo, false), repo);
});
t("from source, the app folder is not mistaken for the person's folder", () => {
  assert.equal(folderArg(["electron", "."], base, true), null);
  assert.equal(folderArg(["electron", "--no-sandbox", base, repo], "/", true), repo);
});
t("no folder, a file or a missing path opens nothing", () => {
  for (const argv of [["mateide"], ["mateide", "file.txt"], ["mateide", "nope"]]) assert.equal(folderArg(argv, base, false), null);
});

rmSync(base, { recursive: true, force: true });
console.log(`${n} tests ok`);
