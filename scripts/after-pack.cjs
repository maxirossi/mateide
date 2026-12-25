// electron-builder hook, run before signing: node-pty starts shells through `spawn-helper` on macOS, and some of its
// published prebuilds lose the execute bit, which only shows up in the installed app ("posix_spawnp failed").
const { chmodSync, existsSync, readdirSync } = require("node:fs");
const { join } = require("node:path");

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== "darwin") return;
  const app = `${context.packager.appInfo.productFilename}.app`;
  const root = join(context.appOutDir, app, "Contents", "Resources", "app.asar.unpacked", "node_modules", "node-pty");
  const dirs = [join(root, "build", "Release")];
  const prebuilds = join(root, "prebuilds");
  if (existsSync(prebuilds)) dirs.push(...readdirSync(prebuilds).map((d) => join(prebuilds, d)));
  const helpers = dirs.map((d) => join(d, "spawn-helper")).filter(existsSync);
  if (!helpers.length) throw new Error("node-pty: spawn-helper is missing from the macOS package");
  for (const h of helpers) chmodSync(h, 0o755);
};
