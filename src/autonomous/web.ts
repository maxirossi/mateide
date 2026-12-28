// Web applications: what an architect must decide, how the result is checked and what the checks mean. Pure functions
// plus the gates that exercise the running application; the workflow itself stays in the engine.
import { execFileSync } from "node:child_process";
import { finding, type Finding } from "./gates.ts";
import { listFields } from "./shared-contract.ts";
import type { Parsed, Schema } from "./schema.ts";
import { parseJson } from "./schema.ts";
import type { WebApp } from "./webhost.ts";

export const isWebRequest = (prompt: string): boolean => /\bHTML\d?\b/i.test(prompt) && /\b(web application|HTTP|REST|aplicaci[oó]n web|servidor)\b/i.test(prompt);

export const WEB_LIMITS = { maxRunMs: 8 * 3_600_000, maxLlmRequests: 300, maxToolCalls: 600, maxCorrections: 60, maxStalledCorrections: 12, tokenBudget: 2_000_000, maxTasks: 12, maxAttemptsPerTask: 5 };
export const WEB_PARAMS = { numCtx: 16_384, numPredict: 6144 };
export const WEB_AGENT_TIMEOUT = 30 * 60_000;

import type { Owner } from "./web-prompts.ts";

export { ARCHITECT_PROMPT, WEB_PROMPTS, type Owner } from "./web-prompts.ts";
const OWNERS: Owner[] = ["database", "backend", "frontend", "documentation"];
export interface Architecture {
  files: { path: string; owner: Owner; purpose: string }[];
  tables: string[];
  api: { method: string; path: string; request: string; response: string }[];
  domIds?: string[];
}

const str = (maxLength: number, minLength = 1): Schema => ({ type: "string", minLength, maxLength });
export const architectureSchema: Schema = {
  type: "object",
  required: ["files", "tables", "api"],
  properties: {
    files: { type: "array", minItems: 3, maxItems: 9, items: { type: "object", required: ["path", "owner", "purpose"], properties: { path: str(60), owner: { type: "string", enum: OWNERS }, purpose: str(200) } } },
    tables: { type: "array", minItems: 1, maxItems: 8, items: str(300) },
    domIds: { type: "array", maxItems: 40, items: str(60) },
    api: { type: "array", minItems: 2, maxItems: 16, items: { type: "object", required: ["method", "path", "request", "response"], properties: { method: { type: "string", enum: ["GET", "POST", "PUT", "DELETE"] }, path: str(80), request: str(200, 0), response: str(200, 0) } } },
  },
};

export function parseArchitecture(text: string): Parsed<Architecture> {
  const parsed = parseJson<Architecture>(text, architectureSchema);
  if (!parsed.ok) return parsed;
  const paths = parsed.value.files.map((f) => f.path);
  if (new Set(paths).size !== paths.length) return { ok: false, error: "two files have the same path" };
  if (paths.some((p) => !/^[\w-]+(\/[\w-]+)*\.(py|html|css|js|md)$/.test(p) || /(^|\/)(AGENTS|CLAUDE)\.md$|^tests?\//.test(p))) return { ok: false, error: "paths are relative, such as app.py or static/index.html" };
  for (const needed of ["app.py", "README.md"]) if (!paths.includes(needed)) return { ok: false, error: `${needed} is missing from files` };
  if (!paths.some((p) => p.endsWith(".html")) || !paths.some((p) => p.endsWith(".js"))) return { ok: false, error: "the frontend needs an .html and a .js file" };
  return parsed;
}

/** Dependencies first: storage, then the server, then the page, its script and styles, and the documentation. */
export function buildOrder(files: Architecture["files"]): Architecture["files"] {
  const rank = (f: Architecture["files"][number]) => OWNERS.indexOf(f.owner) * 10 + ["py", "html", "js", "css", "md"].indexOf(f.path.split(".").pop()!) + (f.path === "app.py" ? 0.5 : 0);
  return [...files].sort((x, y) => rank(x) - rank(y));
}

export const describeArchitecture = (a: Architecture): string =>
  [`Files:\n${a.files.map((f) => `${f.path} (${f.owner}): ${f.purpose}`).join("\n")}`, `Tables:\n${a.tables.join("\n")}`, `HTTP API (JSON):\n${a.api.map((r) => `${r.method} ${r.path} body: ${r.request || "-"} -> ${r.response || "-"}`).join("\n")}`].join("\n\n");

export interface ApiStep { method: string; path: string; body: string; expect: string; contains: string }
export interface ApiTest { steps: ApiStep[] }
export const apiTestSchema: Schema = {
  type: "object",
  required: ["steps"],
  properties: { steps: { type: "array", minItems: 1, maxItems: 8, items: { type: "object", required: ["method", "path", "body", "expect", "contains"], properties: { method: { type: "string", enum: ["GET", "POST", "PUT", "DELETE"] }, path: str(120), body: str(400, 0), expect: { type: "string", enum: ["success", "rejected"] }, contains: str(80, 0) } } } },
};

export const QA_API_PROMPT = [
  "You are Mate QA. Test one feature through the HTTP API of the design, without seeing the code.",
  "Rules:",
  "- steps run in order on an empty database. body is a JSON string, empty for GET.",
  "- expect is \"success\" for a valid request and \"rejected\" for an invalid one.",
  "- contains: a text you sent in an earlier body that must appear in this answer, or empty.",
  "- Use only routes and field names of the design.",
  "Answer only with JSON.",
].join("\n");

/** Only what the test itself establishes is asserted: a value never sent cannot be demanded from the program. */
export function parseApiTest(text: string, architecture: Architecture): Parsed<ApiTest> {
  const parsed = parseJson<ApiTest>(text, apiTestSchema);
  if (!parsed.ok) return parsed;
  const route = (s: ApiStep) => architecture.api.some((r) => r.method === s.method && new RegExp(`^${r.path.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/(\{\w+\}|<\w+>|:\w+)/g, "[^/?]+")}(\\?.*)?$`).test(s.path));
  if (!parsed.value.steps.some(route)) return { ok: false, error: "use the routes of the design" };
  let sent = "";
  const steps = parsed.value.steps.filter(route).map((s) => {
    const contains = s.contains && sent.includes(s.contains) ? s.contains : "";
    if (s.expect === "success") sent += s.body;
    return { ...s, contains };
  });
  return { ok: true, value: { steps } };
}

const EXTERNAL = /\b(?:src|href)\s*=\s*["']https?:\/\/(?!127\.0\.0\.1|localhost)|@import\s+url\(\s*["']?https?:|fetch\(\s*["'`]https?:\/\/(?!127\.0\.0\.1|localhost)/i;

/** Problems visible without running anything. JavaScript is parsed (never run) by the Node that runs MateIDE. */
export function staticFindings(root: string, files: Record<string, string>): Finding[] {
  const out: Finding[] = [];
  const html = Object.entries(files).filter(([p]) => p.endsWith(".html"));
  const scripts = Object.entries(files).filter(([p]) => p.endsWith(".js"));
  for (const [file] of scripts) {
    try {
      execFileSync(process.execPath, ["--check", `${root}/${file}`], { env: { ELECTRON_RUN_AS_NODE: "1" }, stdio: "pipe", timeout: 20_000 });
    } catch (e) {
      const text = String((e as { stderr?: Buffer }).stderr ?? "");
      out.push(finding({ gate: 2, code: "syntax", file, line: Number(/:(\d+)\n/.exec(text)?.[1] ?? 0), message: `JavaScript syntax error: ${/SyntaxError: .*/.exec(text)?.[0] ?? "does not parse"} at line ${/:(\d+)\n/.exec(text)?.[1] ?? "?"}` }));
    }
  }
  for (const [file, content] of Object.entries(files)) if (/\.(html|css|js)$/.test(file) && EXTERNAL.test(content)) out.push(finding({ gate: 3, code: "external_resource", file, message: "It loads something from the internet; the application must work offline." }));
  const ids = new Set([...html, ...scripts].flatMap(([, c]) => [...c.matchAll(/\bid\s*=\s*\\?["'`]([\w-]+)/g), ...c.matchAll(/\.id\s*=\s*["'`]([\w-]+)/g)].map((m) => m[1])));
  // A page that lacks most of what its script uses is the unfinished file; a stray name is a mistake in the script.
  const pageIds = new Set(html.flatMap(([, c]) => [...c.matchAll(/\bid\s*=\s*["']([\w-]+)/g)].map((m) => m[1])));
  for (const [file, content] of scripts) {
    const used = [...new Set([...content.matchAll(/getElementById\(\s*["']([\w-]+)["']\s*\)|querySelector\(\s*["']#([\w-]+)["']\s*\)/g)].map((m) => m[1] ?? m[2]))];
    const missing = [...new Set([...content.matchAll(/getElementById\(\s*["']([\w-]+)["']\s*\)|querySelector\(\s*["']#([\w-]+)["']\s*\)/g)].map((m) => m[1] ?? m[2]).filter((id) => !ids.has(id)))];
    if (!missing.length) continue;
    const name = file.split("/").pop()!;
    const page = (html.find(([, c]) => c.includes(name)) ?? html.find(([p]) => p.endsWith("index.html")) ?? html[0])?.[0];
    if (page && missing.length * 2 > used.filter((id) => pageIds.has(id) || !ids.has(id)).length) out.push(finding({ gate: 3, code: "missing_elements", file: page, detectedIn: file, relatedFiles: [file, page], message: `The page lacks elements that ${file} uses. Add an element with each of these ids: ${missing.join(", ")}.` }));
    else out.push(finding({ gate: 3, code: "missing_elements", file, relatedFiles: page ? [file, page] : [file], message: `The script uses elements that no page defines: ${missing.slice(0, 12).join(", ")}. Page ids available: ${[...ids].slice(0, 30).join(", ") || "none"}.` }));
  }
  for (const [file, content] of html) {
    for (const [, ref] of content.matchAll(/(?:<script[^>]+src|<link[^>]+href)\s*=\s*["']([^"'#?]+)/gi)) {
      const name = ref.replace(/^\.?\//, "").split("/").pop()!;
      if (!/^https?:|^data:/.test(ref) && !Object.keys(files).some((p) => p.endsWith(name))) out.push(finding({ gate: 3, code: "missing_asset", file, message: `The page loads ${ref}, which does not exist.` }));
    }
  }
  return out;
}

const trace = (log: string) => log.split("\n").filter(Boolean).slice(-6).join("\n");
const blame = (log: string, fallback: string, files: string[]) => [...log.matchAll(/File "([^"]+)"/g)].map((m) => files.find((f) => m[1].endsWith(`/${f}`))).filter(Boolean).at(-1) ?? fallback;

export const addressFinding = (app: WebApp): Finding | null =>
  app.host !== "127.0.0.1" || app.port !== 8080 ? finding({ gate: 5, code: "wrong_address", file: "app.py", message: `The server listens on ${app.host || "every interface"}:${app.port}; it must listen on 127.0.0.1:8080.` }) : null;

/** Every route of the contract is called once: a route that is not there, or a method nobody handles, is caught here. */
export async function probeRoutes(app: WebApp, architecture: Architecture, pyFiles: string[]): Promise<Finding[]> {
  const out: Finding[] = [];
  for (const route of architecture.api) {
    const parametrised = /[{<:]/.test(route.path);
    const path = route.path.replace(/(\{\w+\}|<\w+>|:\w+)/g, "1");
    const writes = route.method === "POST" || route.method === "PUT";
    const r = await app.request(route.method, path, writes ? "{}" : "", writes ? { "Content-Type": "application/json" } : {});
    let json = true;
    try {
      JSON.parse(r.body.toString());
    } catch {
      json = false;
    }
    const csv = /text\/csv/.test(r.headers["content-type"] ?? "") || /csv|export/i.test(route.path);
    const problem = r.status === 501 || r.status === 405 ? `nothing handles the method (${r.status})`
      : !r.status ? "it gives no answer"
      : r.status === 404 && !parametrised ? "the route does not exist (404)"
      : r.status >= 500 ? `it fails with ${r.status}`
      : route.method === "GET" && !parametrised && !(r.status === 200 && (json || csv)) ? `it answers ${r.status}${json ? "" : " with something that is not JSON"}`
      : null;
    if (!problem) continue;
    out.push(finding({ gate: 5, code: `route_${route.method}_${route.path}`, file: blame(app.log(), "app.py", pyFiles), message: `${route.method} ${route.path}: ${problem}. The design says: ${route.response || "-"}.\n${r.body.toString().slice(0, 200)}\n${trace(app.log())}` }));
    if (out.length >= 3) break;
  }
  return out;
}

/** The server comes up where it was asked to and serves its own page and assets. */
export async function serverFindings(app: WebApp, architecture: Architecture, pyFiles: string[]): Promise<Finding[]> {
  const address = addressFinding(app);
  if (address) return [address];
  const page = await app.request("GET", "/");
  if (page.status !== 200 || !/<html|<!doctype/i.test(page.body.toString())) return [finding({ gate: 5, code: "no_page", file: blame(app.log(), "app.py", pyFiles), message: `GET / answers ${page.status || "nothing"} instead of the HTML page.\n${trace(app.log())}` })];
  const out: Finding[] = [];
  for (const [, ref] of page.body.toString().matchAll(/(?:<script[^>]+src|<link[^>]+href)\s*=\s*["']([^"'#?]+)/gi)) {
    if (/^(https?:|data:)/.test(ref)) continue;
    const asset = await app.request("GET", ref.startsWith("/") ? ref : `/${ref.replace(/^\.\//, "")}`);
    if (asset.status !== 200) out.push(finding({ gate: 5, code: "asset_not_served", file: "app.py", message: `The page loads ${ref} but the server answers ${asset.status}.` }));
  }
  out.push(...(await probeRoutes(app, architecture, pyFiles)));
  return out;
}

/** A list whose items lack the declared field names breaks every client written against the contract. */
function shapeProblem(declared: string, answer: string): string | null {
  const fields = listFields(declared);
  if (!fields.length) return null;
  let value: unknown;
  try {
    value = JSON.parse(answer);
  } catch {
    return "the answer is not JSON";
  }
  if (!Array.isArray(value)) return "the contract declares a list and the answer is not one";
  const bad = value.find((item) => !item || typeof item !== "object" || Array.isArray(item) || fields.some((f) => !(f in item)));
  return bad === undefined ? null : `each item must be an object with the fields ${fields.join(", ")}`;
}

/** One feature's request sequence against a fresh copy of the application. */
export async function runApiTest(app: WebApp, test: ApiTest, pyFiles: string[], api: Architecture["api"] = []): Promise<{ file: string; message: string } | null> {
  const done: string[] = [];
  for (const step of test.steps) {
    const r = await app.request(step.method, step.path, step.body, step.body ? { "Content-Type": "application/json" } : {});
    const answer = r.body.toString();
    const ok = step.expect === "success" ? r.status >= 200 && r.status < 300 : r.status >= 400 && r.status < 500;
    const problem = !ok ? `expected the request to be ${step.expect === "success" ? "accepted (2xx)" : "rejected (4xx)"}, got ${r.status || r.error || "no answer"}`
      : step.contains && !answer.includes(step.contains) && !answer.includes(JSON.stringify(step.contains).slice(1, -1)) ? `the answer does not include ${JSON.stringify(step.contains)}, which was saved earlier` : null;
    done.push(`${step.method} ${step.path} ${step.body} -> ${r.status}`);
    const shape = !problem && ok && step.method === "GET" ? shapeProblem(api.find((x) => x.method === "GET" && x.path === step.path.split("?")[0])?.response ?? "", answer) : null;
    if (shape) return { file: "app.py", message: `${step.method} ${step.path}\n${shape}\nAnswer: ${answer.slice(0, 300)}` };
    if (problem) return { file: blame(app.log(), "app.py", pyFiles), message: `${step.method} ${step.path} ${step.body}\n${problem}\nAnswer: ${answer.slice(0, 300)}\nRequests so far:\n${done.slice(-4).join("\n")}\n${trace(app.log())}` };
  }
  return null;
}

/** Sections that no request can demonstrate (look and feel, documentation) are proven by static checks only. */
export function needsApiTest(title: string): boolean {
  return !/USER EXPERIENCE|DOCUMENTATION|DOCUMENTACI|DISEÑO|TECHNICAL|T[EÉ]CNIC|APPLICATION$/i.test(title);
}

