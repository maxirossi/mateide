import { createHash } from "node:crypto";
import { posix } from "node:path";
import ts from "typescript";
import type { Assertion, Evidence, GraphEdge, GraphNode } from "../../shared";
import type { DeclFact, FileFacts } from "./jsExtractor";
import { t as tr } from "../../i18n/index.ts";

// Cross-file step of the code view: turns per-file facts into nodes, edges and evidence. Every edge names its relation and keeps
// the lines that sustain it. An import proves an import, not a call; a type name proves nothing about which implementation runs;
// a name like "UserService" is only a hint. What cannot be resolved statically is reported, never drawn.

export interface AnalyzedFile { rel: string; hash: string; facts: FileFacts }
export interface GraphParts { nodes: GraphNode[]; edges: GraphEdge[]; evidence: Evidence[]; warnings: string[] }

const EXTS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
const HTTP_FRAMEWORKS = new Set(["express", "koa", "koa-router", "@koa/router", "fastify", "hono", "@hapi/hapi", "restify", "@nestjs/common", "polka", "connect", "itty-router"]);
const ROLE_BY_DECORATOR: Record<string, string> = { Controller: "controller", Injectable: "provider", Module: "module-class", Entity: "entity", Component: "component", Directive: "directive", Resolver: "resolver", Repository: "repository" };
const ROLE_BY_SUFFIX = /(Controller|Service|Repository|Provider|Resolver|Handler|Gateway|Guard|Middleware)$/;
const MAX_EVIDENCE_PER_EDGE = 12;

const sha = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 12);
const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);

interface TsPaths { dir: string; baseUrl: string | null; paths: [string, string[]][] }

/** `compilerOptions.baseUrl/paths` of every tsconfig.json, parsed as data (nothing of the repo is executed). `extends` is not followed. */
export function loadTsPaths(configs: { rel: string; text: string }[]): TsPaths[] {
  const out: TsPaths[] = [];
  for (const c of configs) {
    if (baseName(c.rel) !== "tsconfig.json") continue;
    try {
      const j = ts.parseConfigFileTextToJson(c.rel, c.text).config as { compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> } } | undefined;
      const co = j?.compilerOptions;
      if (co && (co.paths || co.baseUrl)) out.push({ dir: posix.dirname(c.rel) === "." ? "" : posix.dirname(c.rel), baseUrl: co.baseUrl ?? null, paths: Object.entries(co.paths ?? {}) });
    } catch {
      /* unreadable tsconfig: aliases of that folder stay unresolved and are reported */
    }
  }
  return out.sort((a, b) => b.dir.length - a.dir.length);
}

class Builder {
  nodes = new Map<string, GraphNode>();
  edges = new Map<string, GraphEdge>();
  evidence = new Map<string, Evidence>();
  warnings: string[] = [];
  warn(msg: string) {
    if (!this.warnings.includes(msg)) this.warnings.push(msg);
  }
  constructor(private hashes: Map<string, string>) {}
  ev(rel: string, start: number, end: number, ruleId: string, basis: Evidence["basis"] = "code"): string {
    const id = `ev_${sha(`${rel}|${start}|${end}|${ruleId}`)}`;
    if (!this.evidence.has(id)) this.evidence.set(id, { id, relativePath: rel, startLine: start, endLine: Math.max(start, end), fileHash: this.hashes.get(rel) ?? "", basis, extractor: "js-ts", ruleId });
    return id;
  }
  node(n: GraphNode) {
    if (!this.nodes.has(n.id)) this.nodes.set(n.id, n);
    return this.nodes.get(n.id)!;
  }
  edge(source: string, target: string, relation: string, label: string, assertion: Assertion, evidenceId: string, inferenceReason?: string) {
    if (source === target) return;
    const id = `e_${sha(`${source}|${relation}|${target}`)}`;
    const cur = this.edges.get(id);
    if (!cur) this.edges.set(id, { id, source, target, relation, label, assertion, evidenceIds: [evidenceId], ...(inferenceReason ? { inferenceReason } : {}) });
    else if (!cur.evidenceIds.includes(evidenceId) && cur.evidenceIds.length < MAX_EVIDENCE_PER_EDGE) cur.evidenceIds.push(evidenceId);
  }
}

export function buildCodeGraph(files: AnalyzedFile[], tsconfigs: TsPaths[], detail: "modules" | "symbols", maxNodes: number): GraphParts {
  const byRel = new Map(files.map((f) => [f.rel, f]));
  const b = new Builder(new Map(files.map((f) => [f.rel, f.hash])));
  const unresolved = new Map<string, string[]>();

  // ---- resolution helpers ----
  const tryFile = (p: string): string | null => {
    if (byRel.has(p)) return p;
    for (const e of EXTS) if (byRel.has(p + e)) return p + e;
    for (const e of EXTS) if (byRel.has(`${p}/index${e}`)) return `${p}/index${e}`;
    // TypeScript ESM style: "./x.js" points at x.ts
    const m = /^(.*)\.(m|c)?jsx?$/.exec(p);
    if (m) for (const e of [".ts", ".tsx", ".mts", ".cts"]) if (byRel.has(m[1] + e)) return m[1] + e;
    return null;
  };
  type Res = { kind: "file"; rel: string } | { kind: "external"; pkg: string } | { kind: "unresolved" };
  const resolveSpec = (from: string, spec: string): Res => {
    if (spec.startsWith("node:")) return { kind: "external", pkg: spec };
    if (spec.startsWith("./") || spec.startsWith("../") || spec === "." || spec === "..") {
      const hit = tryFile(posix.normalize(posix.join(posix.dirname(from), spec)));
      return hit ? { kind: "file", rel: hit } : { kind: "unresolved" };
    }
    const dir = posix.dirname(from) === "." ? "" : posix.dirname(from);
    const cfg = tsconfigs.find((c) => c.dir === "" || dir === c.dir || dir.startsWith(`${c.dir}/`));
    if (cfg) {
      const base = cfg.baseUrl ? posix.join(cfg.dir, cfg.baseUrl) : cfg.dir;
      for (const [pat, targets] of cfg.paths) {
        const star = pat.indexOf("*");
        const matched = star < 0 ? (pat === spec ? "" : null) : spec.startsWith(pat.slice(0, star)) && spec.endsWith(pat.slice(star + 1)) ? spec.slice(star, spec.length - (pat.length - star - 1)) : null;
        if (matched === null) continue;
        for (const t of targets) {
          const hit = tryFile(posix.normalize(posix.join(base, star < 0 ? t : t.replace("*", matched))));
          if (hit) return { kind: "file", rel: hit };
        }
        return { kind: "unresolved" }; // matched an alias that points nowhere in the analysed files
      }
      if (cfg.baseUrl) {
        const hit = tryFile(posix.normalize(posix.join(base, spec)));
        if (hit) return { kind: "file", rel: hit };
      }
    }
    const parts = spec.split("/");
    return { kind: "external", pkg: spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0] };
  };

  /** Follows barrels: which file really declares `name` as exported by `rel`. */
  const resolveExport = (rel: string, name: string, seen = new Set<string>()): { rel: string; decl: DeclFact | null } | null => {
    const key = `${rel}#${name}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const f = byRel.get(rel);
    if (!f) return null;
    const d = f.facts.decls.find((x) => x.exported && (name === "default" ? x.isDefault : x.name === name));
    if (d) return { rel, decl: d };
    for (const r of f.facts.reexports) {
      const res = resolveSpec(rel, r.spec);
      if (res.kind !== "file") continue;
      const named = r.names.find((n) => n.exported === name);
      if (named) {
        const hit = resolveExport(res.rel, named.local, seen);
        if (hit) return hit;
      } else if (r.all) {
        const hit = resolveExport(res.rel, name, seen);
        if (hit) return hit;
      }
    }
    return null;
  };

  // ---- structure: folder groups and module nodes ----
  const dirsOf = files.map((f) => posix.dirname(f.rel)).filter((d) => d !== ".");
  const common = (() => {
    if (dirsOf.length === 0) return "";
    const split = dirsOf.map((d) => d.split("/"));
    const first = split[0];
    let n = first.length;
    for (const s of split) {
      let i = 0;
      while (i < n && i < s.length && s[i] === first[i]) i++;
      n = i;
    }
    return first.slice(0, n).join("/");
  })();
  const folderId = (d: string) => `folder:${d}`;
  const ensureFolder = (dir: string): string | undefined => {
    if (!dir || dir === "." || dir === common) return undefined;
    const id = folderId(dir);
    if (!b.nodes.has(id)) {
      const parent = ensureFolder(posix.dirname(dir) === "." ? "" : posix.dirname(dir));
      b.node({ id, kind: "folder", label: baseName(dir), summary: `Carpeta ${dir}`, summarySource: "static", ...(parent ? { parentId: parent } : {}), assertion: "static", evidenceIds: [] });
    }
    return id;
  };
  const fileNodeId = (rel: string) => `file:${rel}`;
  const symNodeId = (rel: string, d: DeclFact) => `sym:${rel}#${d.name}:${d.kind}`;

  const symbolKinds = new Set(["class", "function", "component", "hook"]);
  const describe = (f: AnalyzedFile) => {
    const ds = f.facts.decls.filter((d) => symbolKinds.has(d.kind));
    const bits: string[] = [];
    const cls = ds.filter((d) => d.kind === "class").map((d) => d.name);
    const comps = ds.filter((d) => d.kind === "component").map((d) => d.name);
    const fns = ds.filter((d) => d.kind === "function" || d.kind === "hook").map((d) => d.name);
    if (cls.length) bits.push(`Clases: ${cls.slice(0, 6).join(", ")}${cls.length > 6 ? "…" : ""}`);
    if (comps.length) bits.push(`Componentes: ${comps.slice(0, 6).join(", ")}${comps.length > 6 ? "…" : ""}`);
    if (fns.length) bits.push(`Funciones: ${fns.slice(0, 6).join(", ")}${fns.length > 6 ? "…" : ""}`);
    if (f.facts.routes.length) bits.push(`${f.facts.routes.length} ruta(s) registradas`);
    return bits.length ? bits.join(" · ") : tr("Sin declaraciones de clases ni funciones de nivel superior.");
  };

  for (const f of files) {
    const parent = ensureFolder(posix.dirname(f.rel) === "." ? "" : posix.dirname(f.rel));
    b.node({ id: fileNodeId(f.rel), kind: "module", label: baseName(f.rel), summary: describe(f), summarySource: "static", ...(parent ? { parentId: parent } : {}), assertion: "static", evidenceIds: [b.ev(f.rel, 1, f.facts.lines, "ts-source-file")] });
    if (f.facts.parseErrors > 0) b.warn(tr("{rel}: {parseErrors} error(es) de sintaxis; el análisis de ese archivo puede ser incompleto.", { rel: f.rel, parseErrors: f.facts.parseErrors }));
  }

  // symbol nodes (symbols detail)
  const symNode = new Map<string, string>(); // `${rel}#${declName}` -> node id
  if (detail === "symbols") {
    for (const f of files) {
      for (const d of f.facts.decls) {
        if (!symbolKinds.has(d.kind)) continue;
        let kind = d.kind;
        let assertion: Assertion = "static";
        let reason: string | undefined;
        let rule = d.kindRule;
        if (d.kind === "class") {
          const dec = d.decorators.find((x) => ROLE_BY_DECORATOR[x]);
          const suffix = ROLE_BY_SUFFIX.exec(d.name)?.[1];
          if (dec) {
            kind = ROLE_BY_DECORATOR[dec];
            rule = `decorator:${dec}`;
          } else if (suffix) {
            kind = suffix.toLowerCase();
            assertion = "inferred";
            reason = tr("El nombre termina en «{suffix}»: es solo una pista, el código no declara ese rol.", { suffix });
            rule = "name-suffix-hint";
          }
        } else if (d.kind === "hook") {
          assertion = "inferred";
          reason = tr("El nombre empieza con «use»: convención de React, no una declaración.");
        }
        const id = symNodeId(f.rel, d);
        symNode.set(`${f.rel}#${d.name}`, id);
        b.node({ id, kind, label: d.name, parentId: fileNodeId(f.rel), assertion, evidenceIds: [b.ev(f.rel, d.startLine, d.endLine, rule)], ...(reason ? { inferenceReason: reason } : {}) });
      }
    }
  }

  const endpoint = (rel: string, declName: string | null): string => (detail === "symbols" && declName && symNode.has(`${rel}#${declName}`) ? symNode.get(`${rel}#${declName}`)! : fileNodeId(rel));

  // ---- relations ----
  for (const f of files) {
    const bindings = new Map<string, { rel: string; imported: string | "*"; typeOnly: boolean }>();
    const importsHttp = f.facts.specs.some((s) => HTTP_FRAMEWORKS.has(s.spec));

    for (const imp of f.facts.imports) {
      const res = resolveSpec(f.rel, imp.spec);
      if (res.kind === "unresolved") {
        (unresolved.get(f.rel) ?? unresolved.set(f.rel, []).get(f.rel)!).push(tr("{spec} (línea {line})", { spec: imp.spec, line: imp.line }));
        continue;
      }
      if (res.kind !== "file") continue;
      const rule = imp.dynamic ? "ts-dynamic-import" : imp.typeOnly ? "ts-import-type" : "ts-import-declaration";
      const evId = b.ev(f.rel, imp.line, imp.line, rule);
      b.edge(fileNodeId(f.rel), fileNodeId(res.rel), imp.typeOnly ? "imports-type" : "imports", imp.typeOnly ? tr("importa tipos de") : imp.dynamic ? tr("importa (carga dinámica)") : "importa", "static", evId);
      if (imp.defaultName) bindings.set(imp.defaultName, { rel: res.rel, imported: "default", typeOnly: imp.typeOnly });
      if (imp.ns) bindings.set(imp.ns, { rel: res.rel, imported: "*", typeOnly: imp.typeOnly });
      for (const n of imp.names) bindings.set(n.local, { rel: res.rel, imported: n.imported, typeOnly: n.typeOnly });
    }
    for (const r of f.facts.reexports) {
      const res = resolveSpec(f.rel, r.spec);
      if (res.kind === "unresolved") (unresolved.get(f.rel) ?? unresolved.set(f.rel, []).get(f.rel)!).push(tr("{spec} (línea {line})", { spec: r.spec, line: r.line }));
      if (res.kind === "file") b.edge(fileNodeId(f.rel), fileNodeId(res.rel), "reexports", "reexporta", "static", b.ev(f.rel, r.line, r.line, "ts-reexport"));
    }

    const target = (name: string): { rel: string; decl: DeclFact | null } | null => {
      const bind = bindings.get(name);
      if (!bind) return null;
      return bind.imported === "*" ? { rel: bind.rel, decl: null } : resolveExport(bind.rel, bind.imported);
    };
    const local = (name: string) => f.facts.decls.find((d) => d.name === name) ?? null;

    // constructor injection: the parameter's type names the dependency; interfaces and tokens do not say which implementation runs
    for (const d of f.facts.decls) {
      for (const p of d.ctorParams) {
        if (p.injectToken) {
          b.warn(tr("{rel}: {name} inyecta con el token «{injectToken}» (línea {line}); qué implementación se usa no se resuelve estáticamente.", { rel: f.rel, name: d.name, injectToken: p.injectToken, line: p.line }));
          continue;
        }
        if (!p.typeName) continue;
        const t = target(p.typeName) ?? (local(p.typeName) ? { rel: f.rel, decl: local(p.typeName) } : null);
        if (!t || !t.decl) continue;
        if (t.decl.kind !== "class") {
          b.warn(tr("{rel}: {name} recibe «{typeName}» (línea {line}), que es {v}: no se sabe qué implementación se inyecta, no se dibuja la relación.", { rel: f.rel, name: d.name, typeName: p.typeName, line: p.line, v: t.decl.kind === "interface" ? tr("una interfaz") : tr("un tipo") }));
          continue;
        }
        b.edge(endpoint(f.rel, d.name), endpoint(t.rel, t.decl.name), "injects", "inyecta", "static", b.ev(f.rel, p.line, p.line, "ctor-param-type"));
      }
    }

    // calls, instantiations and JSX usage that resolve to a symbol in another file (or, in the symbols detail, in the same file)
    for (const c of f.facts.calls) {
      const owner = c.owner;
      const relation = c.kind === "new" ? "instantiates" : c.kind === "jsx" ? "renders" : "calls";
      const label = c.kind === "new" ? "instancia" : c.kind === "jsx" ? "renderiza" : tr("llama a");
      const evId = b.ev(f.rel, c.line, c.line, c.kind === "jsx" ? "jsx-element-usage" : c.kind === "new" ? "new-expression" : "call-expression");
      if (c.root === "this") {
        const cls = f.facts.decls.find((d) => d.name === owner && d.kind === "class");
        const param = cls?.ctorParams.find((p) => p.property && p.name === c.chain[0]);
        if (cls && param?.typeName && c.chain.length >= 2) {
          const t = target(param.typeName) ?? (local(param.typeName) ? { rel: f.rel, decl: local(param.typeName) } : null);
          if (t?.decl?.kind === "class") b.edge(endpoint(f.rel, owner), endpoint(t.rel, t.decl.name), "calls", tr("llama a"), "static", b.ev(f.rel, c.line, c.line, "this-injected-call"));
        }
        continue;
      }
      const bind = bindings.get(c.root);
      if (bind && !bind.typeOnly) {
        let t: { rel: string; decl: DeclFact | null } | null;
        if (bind.imported === "*") t = c.chain.length ? resolveExport(bind.rel, c.chain[0]) : null;
        else t = resolveExport(bind.rel, bind.imported);
        if (t && t.rel !== f.rel) {
          // a call needs a callable/instantiable target; calling an object's method keeps the object as target
          if (t.decl && !symbolKinds.has(t.decl.kind) && t.decl.kind !== "variable") continue;
          b.edge(endpoint(f.rel, owner), t.decl ? endpoint(t.rel, t.decl.name) : fileNodeId(t.rel), relation, label, "static", evId);
        }
        continue;
      }
      if (detail === "symbols" && c.chain.length === 0 && c.kind !== "jsx") {
        const l = local(c.root);
        if (l && symbolKinds.has(l.kind) && l.name !== owner) b.edge(endpoint(f.rel, owner), endpoint(f.rel, l.name), relation, label, "static", evId);
      } else if (detail === "symbols" && c.kind === "jsx" && c.chain.length === 0) {
        const l = local(c.root);
        if (l && l.kind === "component" && l.name !== owner) b.edge(endpoint(f.rel, owner), endpoint(f.rel, l.name), "renders", "renderiza", "static", evId);
      }
    }

    // route registrations: `router.get('/x', handler)` and decorated controller methods
    for (const r of f.facts.routes) {
      const evId = b.ev(f.rel, r.line, r.line, importsHttp ? "http-route-call" : "route-shaped-call");
      const assertion: Assertion = importsHttp ? "static" : "inferred";
      const reason = importsHttp ? undefined : tr("Llamada con forma de ruta ({object}.{v}('{path}', …)), pero el archivo no importa ningún framework HTTP conocido.", { object: r.object, v: r.method.toLowerCase(), path: r.path });
      const handler = r.handler;
      let hFile: string | null = null;
      let hDecl: DeclFact | null = null;
      if (handler) {
        const l = handler.chain.length === 0 ? local(handler.root) : null;
        if (l) {
          hFile = f.rel;
          hDecl = l;
        } else {
          const t = target(handler.root);
          if (t) {
            hFile = t.rel;
            hDecl = t.decl;
          }
        }
      }
      if (detail === "symbols") {
        const id = `route:${f.rel}#${r.method} ${r.path}@${r.line}`;
        b.node({ id, kind: "route", label: `${r.method} ${r.path}`, parentId: fileNodeId(f.rel), assertion, evidenceIds: [evId], ...(reason ? { inferenceReason: reason } : {}) });
        if (hFile) b.edge(id, hDecl ? endpoint(hFile, hDecl.name) : fileNodeId(hFile), "routes-to", tr("enruta a"), assertion, evId, reason);
      } else if (hFile && hFile !== f.rel) {
        b.edge(fileNodeId(f.rel), fileNodeId(hFile), "registers", tr("registra ruta en"), assertion, evId, reason);
      }
    }
    if (detail === "symbols") {
      for (const d of f.facts.decls) {
        if (d.kind !== "class" || !d.decorators.includes("Controller")) continue;
        for (const m of d.methods) {
          const http = m.decorators.find((x) => ["Get", "Post", "Put", "Delete", "Patch", "Options", "Head", "All"].includes(x.name));
          if (!http) continue;
          const path = `/${[d.decoratorArg, http.arg].filter((x) => x).map((x) => String(x).replace(/^\/|\/$/g, "")).filter(Boolean).join("/")}`;
          const evId = b.ev(f.rel, m.startLine, m.endLine, "nest-route-decorator");
          const id = `route:${f.rel}#${http.name.toUpperCase()} ${path}@${m.startLine}`;
          b.node({ id, kind: "route", label: `${http.name.toUpperCase()} ${path}`, parentId: fileNodeId(f.rel), assertion: "static", evidenceIds: [evId] });
          b.edge(id, endpoint(f.rel, d.name), "routes-to", tr("enruta a"), "static", evId);
        }
      }
    }
  }

  if (unresolved.size > 0) {
    const sample = [...unresolved.entries()].slice(0, 5).map(([rel, l]) => `${rel}: ${l.slice(0, 3).join(", ")}`);
    const total = [...unresolved.values()].reduce((n, l) => n + l.length, 0);
    b.warn(tr("{total} import(s) relativos o con alias no se pudieron resolver dentro del alcance (por ejemplo {v}). No se dibujan.", { total, v: sample.join("; ") }));
  }

  // ---- limit: never truncate silently ----
  let nodes = [...b.nodes.values()];
  if (nodes.length > maxNodes) {
    const keep = new Set(nodes.slice(0, maxNodes).map((n) => n.id));
    for (const n of nodes) if (n.parentId && !keep.has(n.parentId)) keep.delete(n.id);
    b.warn(tr("El grafo tiene {n} nodos y el límite es {maxNodes}: se muestran los primeros {size}. Acotá el alcance a una aplicación o carpeta, o usá el detalle «módulos».", { n: nodes.length, maxNodes, size: keep.size }));
    nodes = nodes.filter((n) => keep.has(n.id));
    (b as unknown as { truncated: boolean }).truncated = true;
  }
  const ids = new Set(nodes.map((n) => n.id));
  const edges = [...b.edges.values()].filter((e) => ids.has(e.source) && ids.has(e.target));
  const usedEv = new Set([...nodes.flatMap((n) => n.evidenceIds), ...edges.flatMap((e) => e.evidenceIds)]);
  const evidence = [...b.evidence.values()].filter((e) => usedEv.has(e.id));
  nodes.sort((a, c) => (a.id < c.id ? -1 : 1));
  edges.sort((a, c) => (a.id < c.id ? -1 : 1));
  evidence.sort((a, c) => (a.id < c.id ? -1 : 1));
  return { nodes, edges, evidence, warnings: b.warnings };
}
