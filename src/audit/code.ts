// Static reading of the project: what there is, what it imports and a few patterns worth a look. Nothing is executed.
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import type { Finding } from "./model.ts";

const IGNORED = new Set([".git", ".claude", ".mateide", "__pycache__", "node_modules", "data", "dist", "build", "out", "artifacts", ".venv", "target"]);
const LANGUAGE: Record<string, string> = { ".py": "Python", ".js": "JavaScript", ".mjs": "JavaScript", ".ts": "TypeScript", ".tsx": "TypeScript", ".html": "HTML", ".css": "CSS", ".md": "Markdown", ".json": "JSON", ".svg": "SVG", ".java": "Java", ".go": "Go", ".rs": "Rust" };
const SECRET_FILE = /(^|\/)(\.env[^/]*|id_rsa|credentials[^/]*)$|\.(pem|key|p12|db|sqlite)$/i;
const RISKS: [RegExp, Finding["severity"], string, string][] = [
  [/\binnerHTML\b|\bouterHTML\b|insertAdjacentHTML|dangerouslySetInnerHTML/, "medium", "security", "Escritura de HTML sin escapar"],
  [/(?<![.\w])eval\(|new Function\(/, "high", "security", "Evaluación dinámica de código"],
  [/shell\s*=\s*True|os\.system\(|child_process.*\bexec\(/, "high", "security", "Ejecución a través de shell"],
  [/verify\s*=\s*False|rejectUnauthorized:\s*false/, "high", "security", "Verificación TLS desactivada"],
  [/\b(TODO|FIXME|HACK|XXX)\b/, "low", "debt", "Marca de deuda pendiente"],
];

export interface ProjectCode {
  files: { path: string; bytes: number; lines: number; language: string; text: string; bornAt: number; modifiedAt: number }[];
  dependencies: string[];
  findings: Finding[];
}

export function readProject(root: string): ProjectCode {
  const files: ProjectCode["files"] = [];
  const walk = (dir: string, prefix: string) => {
    for (const name of readdirSync(dir).sort()) {
      if (IGNORED.has(name) || files.length >= 800) continue;
      const full = join(dir, name);
      const st = lstatSync(full);
      if (st.isDirectory()) walk(full, `${prefix}${name}/`);
      // Links are not followed: the audit never reads outside the project.
      else if (st.isFile() && !SECRET_FILE.test(prefix + name) && st.size <= 512_000) {
        const data = readFileSync(full);
        if (data.includes(0)) continue;
        const text = data.toString();
        files.push({ path: prefix + name, bytes: st.size, lines: text.split("\n").length - (text.endsWith("\n") ? 1 : 0), language: LANGUAGE[extname(name)] ?? "otro", text, bornAt: statSync(full).birthtimeMs, modifiedAt: st.mtimeMs });
      }
    }
  };
  if (existsSync(root)) walk(root, "");

  const dependencies = new Set<string>();
  const local = new Set(files.flatMap((f) => f.path.split("/").map((p) => p.replace(/\.[^.]+$/, ""))));
  for (const f of files) {
    if (f.path.endsWith("package.json")) {
      try {
        const p = JSON.parse(f.text);
        for (const k of Object.keys({ ...p.dependencies, ...p.devDependencies })) dependencies.add(`npm: ${k}`);
      } catch {
        /* not ours to judge */
      }
    }
    if (f.language === "Python") for (const m of f.text.matchAll(/^\s*(?:from\s+([a-zA-Z_]\w*)|import\s+([a-zA-Z_]\w*))/gm)) if (!local.has(m[1] ?? m[2])) dependencies.add(`python: ${m[1] ?? m[2]}`);
    if (f.language === "JavaScript" || f.language === "TypeScript") for (const m of f.text.matchAll(/(?:from|import)\s+["']([^."'][^"']*)["']/g)) dependencies.add(`js: ${m[1]}`);
  }

  const findings: Finding[] = [];
  for (const f of files) {
    if (f.language === "Markdown") continue;
    f.text.split("\n").forEach((line, i) => {
      for (const [re, severity, area, text] of RISKS) if (re.test(line) && findings.length < 60) findings.push({ id: `SCAN-${findings.length + 1}`, severity, area, text, location: `${f.path}:${i + 1}`, confidence: "VERIFIED" });
    });
    if (f.lines > 500) findings.push({ id: `SCAN-${findings.length + 1}`, severity: "low", area: "maintainability", text: `Archivo de ${f.lines} líneas`, location: f.path, confidence: "VERIFIED" });
  }
  return { files, dependencies: [...dependencies].sort(), findings };
}
