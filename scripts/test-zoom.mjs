// Tests of the keyboard zoom: which keys zoom and how far.
// Run: node scripts/test-zoom.mjs
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const out = join(process.cwd(), "node_modules", ".cache", "mateide-zoom-test", "zoom.mjs");
await build({ entryPoints: [join(process.cwd(), "src/main/zoom.ts")], bundle: true, platform: "node", format: "esm", outfile: out, logLevel: "silent" });
const Z = await import(pathToFileURL(out).href);

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok  ${name}`); };
const key = (k, o = {}) => ({ type: "keyDown", key: k, control: true, meta: false, alt: false, ...o });

t("Ctrl with +, =, - and 0 zooms", () => {
  for (const [k, action] of [["+", "in"], ["=", "in"], ["-", "out"], ["_", "out"], ["0", "reset"]]) assert.equal(Z.zoomAction(key(k), "linux"), action, k);
});
t("other keys, key releases, AltGr and keys without the modifier are left alone", () => {
  for (const input of [key("a"), key("+", { type: "keyUp" }), key("-", { alt: true }), key("-", { control: false })]) assert.equal(Z.zoomAction(input, "linux"), null);
});
t("macOS uses Cmd", () => {
  assert.equal(Z.zoomAction(key("+", { control: false, meta: true }), "darwin"), "in");
  assert.equal(Z.zoomAction(key("-"), "darwin"), null);
});
t("the level stays in range and reset returns to the original size", () => {
  assert.equal(Z.nextZoom(0, "in"), 0.5);
  assert.equal(Z.nextZoom(5, "in"), 5);
  assert.equal(Z.nextZoom(-3, "out"), -3);
  assert.equal(Z.nextZoom(2, "reset"), 0);
  for (const bad of [undefined, "1", NaN, 99]) assert.equal(Z.savedZoom(bad), 0);
});
console.log(`\n${n} tests passed`);
