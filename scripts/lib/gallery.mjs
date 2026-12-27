// Manifest, offline gallery and ZIP of the captured screenshots.
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { OUT, readJson } from "./app.mjs";

const manifestFile = join(OUT, "manifest.json");

export function recorder(source) {
  const entries = [];
  return {
    entries,
    async capture(app, meta) {
      const entry = { ...meta, source, capturedAt: new Date().toISOString(), status: "captured", issues: [] };
      try {
        entry.issues = await app.inspect();
        const png = await app.png();
        mkdirSync(dirname(join(OUT, meta.file)), { recursive: true });
        writeFileSync(join(OUT, meta.file), png);
      } catch (e) {
        entry.status = "failed";
        entry.reason = e.message;
        entry.file = meta.file;
      }
      entries.push(entry);
      return entry.status === "captured";
    },
    unavailable(section, reason) {
      entries.push({ section, source, status: "unavailable", reason, capturedAt: new Date().toISOString(), issues: [] });
    },
    /** Replaces this source's entries in the manifest and rebuilds the gallery and the ZIP. */
    write() {
      mkdirSync(OUT, { recursive: true });
      const all = [...readJson(manifestFile, []).filter((e) => e.source !== source), ...entries];
      writeFileSync(manifestFile, JSON.stringify(all, null, 2));
      writeFileSync(join(OUT, "index.html"), html(all));
      const zip = join(OUT, "..", "screenshots.zip");
      rmSync(zip, { force: true });
      execFileSync("zip", ["-qr", zip, "screenshots"], { cwd: join(OUT, "..") });
      const count = (s) => entries.filter((e) => e.status === s).length;
      console.log(`${count("captured")} captured, ${count("failed")} failed, ${count("unavailable")} unavailable`);
      for (const e of entries.filter((x) => x.status !== "captured")) console.log(`  ${e.status}: ${e.section} ${e.theme ?? ""} ${e.lang ?? ""} - ${e.reason}`);
      console.log(`Gallery: ${join(OUT, "index.html")}\nZIP: ${zip}`);
    },
  };
}

const html = (entries) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>MateIDE screenshots</title>
<style>
body{font-family:system-ui,sans-serif;margin:20px;background:#181818;color:#ddd}
select,input{font:inherit;margin-right:8px;padding:4px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:14px;margin-top:16px}
figure{margin:0;border:1px solid #333;padding:8px;border-radius:4px}
img{width:100%;cursor:zoom-in;display:block}
figcaption{font-size:12px;line-height:1.5;margin-top:6px}
.bad{color:#f48771}
#big{position:fixed;inset:0;background:#000d;display:none;overflow:auto;cursor:zoom-out;padding:20px}
#big img{width:auto;max-width:100%;margin:auto;cursor:zoom-out}
</style></head><body>
<h1>MateIDE screenshots</h1>
<div id="filters"></div><div class="grid" id="grid"></div><div id="big"><img alt=""></div>
<script>
const data = ${JSON.stringify(entries).replace(/</g, "\\u003c")};
const keys = ["section", "theme", "lang", "resolution", "status", "source"];
const filters = document.getElementById("filters"), grid = document.getElementById("grid"), big = document.getElementById("big");
for (const k of keys) {
  const s = document.createElement("select"); s.dataset.k = k;
  s.append(new Option("All " + k, ""));
  for (const v of [...new Set(data.map((e) => e[k]).filter(Boolean))].sort()) s.append(new Option(v, v));
  s.onchange = draw; filters.append(s);
}
function draw() {
  grid.replaceChildren();
  for (const e of data.filter((e) => [...filters.children].every((s) => !s.value || e[s.dataset.k] === s.value))) {
    const f = document.createElement("figure"), c = document.createElement("figcaption");
    if (e.status === "captured") { const i = document.createElement("img"); i.src = e.file; i.loading = "lazy"; i.alt = e.section; i.onclick = () => { big.firstElementChild.src = e.file; big.style.display = "block"; }; f.append(i); }
    c.textContent = [e.section, e.theme, e.lang, e.resolution, e.capturedAt, e.status, e.source].filter(Boolean).join(" · ");
    if (e.reason || e.issues.length) { const w = document.createElement("div"); w.className = "bad"; w.textContent = e.reason || e.issues.join("; "); c.append(w); }
    f.append(c); grid.append(f);
  }
}
big.onclick = () => (big.style.display = "none");
draw();
</script></body></html>
`;
