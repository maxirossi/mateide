// Release checks and files, used by .github/workflows/release.yml (and runnable by hand).
//   npm run release:prepare -- <version|prerelease|patch|minor|major>   sets the version and dates the changelog
//   node scripts/release.mjs check-tag v0.1.0-alpha.1   the tag matches package.json
//   node scripts/release.mjs verify <dir>               every installer is there and looks like its format
//   node scripts/release.mjs checksums <dir>            writes <dir>/SHA256SUMS.txt
//   node scripts/release.mjs notes <file>               writes the release notes (CHANGELOG entry + download table)
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = "https://github.com/maxirossi/mateide";
const pkg = () => JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

// X.Y.Z or X.Y.Z-(alpha|beta|rc).N
const VERSION = /^\d+\.\d+\.\d+(-(alpha|beta|rc)\.\d+)?$/;

export function checkTag(tag, version) {
  if (!VERSION.test(version)) throw new Error(`Unsupported version "${version}" in package.json: use X.Y.Z or X.Y.Z-(alpha|beta|rc).N`);
  if (tag !== `v${version}`) throw new Error(`Tag "${tag}" does not match package.json version "${version}" (expected tag "v${version}").`);
  return { version, prerelease: version.includes("-") };
}

export const installers = (v) => [
  { os: "Linux (x64)", file: `MateIDE-${v}-linux-x64.AppImage`, magic: [0, "7f454c46"] },
  { os: "Debian / Ubuntu (x64)", file: `MateIDE-${v}-linux-x64.deb`, magic: [0, "213c617263683e0a"] },
  { os: "Windows (x64)", file: `MateIDE-${v}-windows-x64-setup.exe`, magic: [0, "4d5a"] },
  { os: "macOS (Intel x64)", file: `MateIDE-${v}-macos-x64.dmg`, magic: [-512, "6b6f6c79"] },
  { os: "macOS (Apple Silicon arm64)", file: `MateIDE-${v}-macos-arm64.dmg`, magic: [-512, "6b6f6c79"] },
];

/** Problems found in `dir`; an empty list means every installer is present, non-trivial and of the right format. */
export function verify(dir, version, minBytes = 20 * 1024 * 1024) {
  const problems = [];
  for (const { file, magic: [at, hex] } of installers(version)) {
    let fd;
    try {
      fd = openSync(join(dir, file), "r");
      const { size } = fstatSync(fd);
      if (size < minBytes) problems.push(`${file}: only ${size} bytes`);
      const buf = Buffer.alloc(hex.length / 2);
      readSync(fd, buf, 0, buf.length, at < 0 ? Math.max(0, size + at) : at);
      if (buf.toString("hex") !== hex) problems.push(`${file}: not the expected file format`);
    } catch (e) {
      problems.push(`${file}: ${e.code === "ENOENT" ? "missing" : e.message}`);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  return problems;
}

/** The files installed copies read to find an update (Linux, Windows, macOS), prereleases included. */
export const updateFiles = ["latest-linux.yml", "latest.yml", "latest-mac.yml"];

/** Missing update files, or ones written for another version: without them installed copies never see the release. */
export function verifyUpdates(dir, version) {
  return updateFiles.flatMap((file) => {
    if (!existsSync(join(dir, file))) return [`${file}: missing`];
    return readFileSync(join(dir, file), "utf8").split(/\r?\n/).includes(`version: ${version}`) ? [] : [`${file}: not for version ${version}`];
  });
}

/** Turns the "Unreleased" section into the one of this version. */
export function stampChangelog(text, version) {
  if (!/^## \[Unreleased\]/m.test(text)) throw new Error('CHANGELOG.md has no "## [Unreleased]" section with the changes of this version.');
  return text.replace(/^## \[Unreleased\].*$/m, `## [${version}]`);
}

/** Same format `sha256sum -c` and `shasum -a 256 -c` read. */
export const checksums = (dir, version) =>
  installers(version).map(({ file }) => `${createHash("sha256").update(readFileSync(join(dir, file))).digest("hex")}  ${file}\n`).join("");

export function changelogEntry(text, version) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith(`## [${version}]`));
  if (start < 0) throw new Error(`CHANGELOG.md has no "## [${version}]" entry.`);
  const end = lines.findIndex((l, i) => i > start && l.startsWith("## ["));
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n").trim();
}

export function notes(changelog, version) {
  const rows = installers(version).map((i) => `| ${i.os} | [${i.file}](${REPO}/releases/download/v${version}/${i.file}) |`);
  return `## Downloads / Descargas\n\n| System / Sistema | File / Archivo |\n| --- | --- |\n${rows.join("\n")}\n\nChecksums: [SHA256SUMS.txt](${REPO}/releases/download/v${version}/SHA256SUMS.txt)\n\n${changelogEntry(changelog, version)}\n`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, arg] = process.argv.slice(2);
  const { version } = pkg();
  try {
    if (command === "prepare") {
      const file = new URL("../CHANGELOG.md", import.meta.url);
      const changelog = readFileSync(file, "utf8");
      stampChangelog(changelog, "0.0.0"); // fails before anything is changed
      if (!arg || !process.env.npm_execpath) throw new Error("usage: npm run release:prepare -- <version|prerelease|patch|minor|major>");
      const npm = (...a) => execFileSync(process.execPath, [process.env.npm_execpath, "version", ...a, "--no-git-tag-version"], { stdio: "pipe" });
      npm(arg);
      const next = pkg().version;
      if (!VERSION.test(next)) {
        npm(version);
        throw new Error(`Unsupported version "${next}": use X.Y.Z or X.Y.Z-(alpha|beta|rc).N`);
      }
      writeFileSync(file, stampChangelog(changelog, next));
      console.log(`version ${next}. Review, commit, then: git tag -a v${next} -m "MateIDE ${next}" && git push origin main v${next}`);
    } else if (command === "check-tag") {
      const r = checkTag(arg, version);
      console.log(`version=${r.version}\nprerelease=${r.prerelease}`);
    } else if (command === "verify") {
      const problems = [...verify(arg, version), ...verifyUpdates(arg, version)];
      if (problems.length) throw new Error(problems.join("\n"));
      console.log(`all ${installers(version).length} installers verified`);
    } else if (command === "checksums") {
      writeFileSync(join(arg, "SHA256SUMS.txt"), checksums(arg, version));
    } else if (command === "notes") {
      writeFileSync(arg, notes(readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8"), version));
    } else throw new Error("usage: release.mjs prepare <version> | check-tag <tag> | verify <dir> | checksums <dir> | notes <file>");
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
