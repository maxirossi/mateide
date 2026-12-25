// Tests of which copies of MateIDE update themselves.
// Run: node scripts/test-update.mjs
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const out = join(process.cwd(), "node_modules", ".cache", "mateide-update-test", "updatePolicy.mjs");
await build({ entryPoints: [join(process.cwd(), "src/main/updatePolicy.ts")], bundle: true, platform: "node", format: "esm", outfile: out, logLevel: "silent" });
const { updateMode } = await import(pathToFileURL(out).href);
const mode = (o) => updateMode({ packaged: true, platform: "linux", appImage: false, packageType: null, ...o });

assert.equal(mode({ packaged: false, platform: "win32" }), "off");
assert.equal(mode({ platform: "win32" }), "install");
assert.equal(mode({ appImage: true }), "install");
assert.equal(mode({ packageType: "deb" }), "install");
assert.equal(mode({}), "manual");
assert.equal(mode({ platform: "darwin" }), "manual");
console.log("ok  update mode per system and package");
