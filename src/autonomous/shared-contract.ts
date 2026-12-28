// What the files of a web application share, fixed from the architect's design before anything is written. Each
// specialist gets only its part, and the parts are checked against each other without asking a model.
import { finding, type Finding } from "./gates.ts";
import type { Owner } from "./web-prompts.ts";
import type { Architecture } from "./web.ts";

export interface SharedContract {
  version: number;
  api: { method: string; path: string; request: string; response: string }[];
  entities: { name: string; definition: string }[];
  domIds: string[];
  pythonModules: string[];
  scripts: string[];
  files: string[];
  entryPoint: "app.py";
}

export function buildSharedContract(a: Architecture): SharedContract {
  const files = a.files.map((f) => f.path);
  return {
    version: 1,
    api: a.api,
    entities: a.tables.map((definition) => ({ name: /^\s*(\w+)/.exec(definition)?.[1] ?? "table", definition })),
    domIds: [...new Set(a.domIds ?? [])],
    pythonModules: files.filter((f) => f.endsWith(".py") && f !== "app.py"),
    scripts: files.filter((f) => f.endsWith(".js")),
    files,
    entryPoint: "app.py",
  };
}

export function fragment(c: SharedContract, owner: Owner): string {
  const api = `HTTP API (JSON):\n${c.api.map((r) => `${r.method} ${r.path} body: ${r.request || "-"} -> ${r.response || "-"}`).join("\n")}`;
  const tables = `Tables:\n${c.entities.map((e) => e.definition).join("\n")}`;
  const parts = [`Contract version ${c.version}. Files: ${c.files.join(", ")}`];
  if (owner === "database") parts.push(tables);
  if (owner === "backend") parts.push(api, tables, `Entry point: ${c.entryPoint}. Python modules of the project: ${c.pythonModules.join(", ") || "none"}; import every module you use. Implement one handler per method (do_GET, do_POST, do_PUT, do_DELETE) with exactly these paths.`);
  if (owner === "frontend") parts.push(api, `JavaScript files: ${c.scripts.join(", ")}`, ...(c.domIds.length ? [`Element ids shared by the page and the scripts: ${c.domIds.join(", ")}`] : []));
  if (owner === "documentation") parts.push(`Start with: python3 ${c.entryPoint}`, api);
  return parts.join("\n\n");
}

const pattern = (path: string) => new RegExp(`^${path.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/(\{\w+\}|<\w+>|:\w+)/g, "[^/]+")}/?$`);

/** Every fetch() of a script must name a route and method of the contract. Addresses built at run time are skipped. */
export function fetchFindings(c: SharedContract, files: Record<string, string>): Finding[] {
  const out: Finding[] = [];
  for (const [file, content] of Object.entries(files).filter(([p]) => /\.(js|html)$/.test(p))) {
    const calls = [...content.matchAll(/\bfetch\(\s*(["'`])((?:(?!\1).)*)\1/g)];
    const wrong: string[] = [];
    for (const [i, call] of calls.entries()) {
      const url = call[2].replace(/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/, "").replace(/^\$\{[\w.]+\}(?=\/)/, "").replace(/\$\{[^}]*\}/g, "1").split("?")[0];
      // A dot means a static file; no leading slash means the address is composed elsewhere.
      if (!url.startsWith("/") || url.includes(".")) continue;
      const rest = content.slice(call.index! + call[0].length, calls[i + 1]?.index ?? call.index! + call[0].length + 300);
      const method = (/^\s*,\s*\{[\s\S]{0,200}?method\s*:\s*["'`](\w+)/.exec(rest)?.[1] ?? "GET").toUpperCase();
      // A method held in a variable cannot be judged here.
      if (/^\s*,(?!\s*\{)/.test(rest) || /^\s*,\s*\{[\s\S]{0,200}?method\s*[,}]/.test(rest)) continue;
      if (!c.api.some((r) => r.method === method && pattern(r.path).test(url))) wrong.push(`${method} ${url}`);
    }
    if (wrong.length) out.push(finding({ gate: 3, code: "route_contract", file, message: `It requests ${[...new Set(wrong)].join(", ")}, which the contract does not define. The routes are: ${c.api.map((r) => `${r.method} ${r.path}`).join(", ")}.` }));
  }
  return out;
}

/** Field names a declared list response promises for each item, e.g. `[{"id": 1, "text": ""}]`. */
export function listFields(response: string): string[] {
  if (!/^\s*\[\s*\{/.test(response)) return [];
  return [...response.matchAll(/["']?([A-Za-z_]\w*)["']?\s*:/g)].map((m) => m[1]);
}
