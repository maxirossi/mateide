// Tests of the release checks (scripts/release.mjs).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changelogEntry, checkTag, checksums, installers, notes, stampChangelog, updateFiles, verify, verifyUpdates } from "./release.mjs";

let n = 0;
const test = (name, fn) => { fn(); n++; console.log(`ok - ${name}`); };
const dir = mkdtempSync(join(tmpdir(), "mateide-release-"));

test("supported versions match their tag and alpha, beta and rc are prereleases", () => {
  for (const v of ["0.1.0-alpha.1", "0.1.0-alpha.2", "0.1.0-beta.1", "0.1.0-rc.1"]) assert.equal(checkTag(`v${v}`, v).prerelease, true, v);
  for (const v of ["0.1.0", "0.2.0", "1.0.0"]) assert.equal(checkTag(`v${v}`, v).prerelease, false, v);
});

test("a different tag or an unknown kind of version fails", () => {
  assert.throws(() => checkTag("v0.1.0", "0.1.0-alpha.1"), /does not match/);
  assert.throws(() => checkTag("0.1.0", "0.1.0"), /does not match/);
  assert.throws(() => checkTag("v1.0.0-nightly.1", "1.0.0-nightly.1"), /Unsupported/);
});

test("missing or wrong files are reported; good ones pass and get checksums", () => {
  assert.equal(verify(dir, "1.0.0", 1).length, installers("1.0.0").length);
  for (const { file, magic: [at, hex] } of installers("1.0.0")) {
    const body = Buffer.alloc(1024);
    Buffer.from(hex, "hex").copy(body, at < 0 ? body.length + at : at);
    writeFileSync(join(dir, file), body);
  }
  assert.deepEqual(verify(dir, "1.0.0", 1), []);
  assert.match(checksums(dir, "1.0.0"), /^[0-9a-f]{64} {2}MateIDE-1\.0\.0-linux-x64\.AppImage\n/);
  writeFileSync(join(dir, "MateIDE-1.0.0-windows-x64-setup.exe"), "no");
  assert.match(verify(dir, "1.0.0", 1).join(), /windows.*format/);
});

test("update files must exist and name this version", () => {
  assert.equal(verifyUpdates(dir, "1.0.0-alpha.2").length, 3);
  for (const f of updateFiles) writeFileSync(join(dir, f), "version: 1.0.0-alpha.2\n");
  assert.deepEqual(verifyUpdates(dir, "1.0.0-alpha.2"), []);
  writeFileSync(join(dir, "latest.yml"), "version: 1.0.0-alpha.1\n");
  assert.match(verifyUpdates(dir, "1.0.0-alpha.2").join(), /latest\.yml: not for/);
});

test("preparing a version renames the Unreleased section", () => {
  assert.equal(stampChangelog("## [Unreleased]\n\nx\n", "1.0.0"), "## [1.0.0]\n\nx\n");
  assert.throws(() => stampChangelog("## [1.0.0]\n", "1.0.1"), /Unreleased/);
});

test("the notes hold only the entry of that version and link to its tag", () => {
  const log = "# C\n\n## [1.0.0] - x\n\nnuevo\n\n## [0.9.0]\n\nviejo\n";
  assert.equal(changelogEntry(log, "1.0.0"), "nuevo");
  assert.throws(() => changelogEntry(log, "2.0.0"), /no "## \[2\.0\.0\]"/);
  assert.ok(notes(log, "1.0.0").includes("/releases/download/v1.0.0/MateIDE-1.0.0-macos-arm64.dmg"));
});

rmSync(dir, { recursive: true, force: true });
console.log(`\n${n} tests passed`);
