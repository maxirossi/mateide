import { createHash } from "node:crypto";
import { posix } from "node:path";
import { parse as parseYaml, parseDocument, LineCounter, isMap, isSeq, isScalar, type Node as YNode } from "yaml";
import type { Assertion, Evidence, GraphEdge, GraphNode } from "../../shared";
import type { GraphParts } from "./codeGraph";
import { t as tr } from "../../i18n/index.ts";

// Architecture view: apps, packages, services and resources, read from manifests and config (parsed as data, never executed).
// Three levels are kept apart: a dependency DECLARED in package.json is not a use; a resource CONFIGURED (a Compose service) is not
// a connection; only a connection IDENTIFIED in code (an import of a known client) is "static", and even then its purpose stays unknown.
// Compose `depends_on` is a start-order dependency, not an HTTP call; `ports` do not prove two services talk.

export const ARCH_ANALYZER_VERSION = "arch@1";

export interface ArchFile { rel: string; hash: string; text: string; lines: number }
export interface CodeSpecs { rel: string; specs: { spec: string; line: number; typeOnly: boolean }[]; hash: string }

/** Packages whose import in code shows a client for that kind of resource. The list says what the package IS, not how the app uses it. */
const RESOURCES: { pkgs: RegExp; kind: string; name: string; verb: string }[] = [
  { pkgs: /^(pg|pg-promise|postgres|@prisma\/client|typeorm|sequelize|knex|drizzle-orm|mysql2?|mongodb|mongoose|better-sqlite3|sqlite3|node:sqlite|kysely|@mikro-orm\/.*)$/, kind: "database", name: "base de datos", verb: "consulta" },
  { pkgs: /^(redis|ioredis|@redis\/client)$/, kind: "cache", name: "Redis", verb: "usa" },
  { pkgs: /^(amqplib|kafkajs|@aws-sdk\/client-sqs|bullmq|bull|nats|mqtt|@google-cloud\/pubsub)$/, kind: "queue", name: "cola / broker de mensajes", verb: "publica o consume" },
  { pkgs: /^(axios|node-fetch|got|undici|ky|superagent)$/, kind: "http-client", name: "clientes HTTP", verb: "puede llamar a servicios por HTTP" },
  { pkgs: /^(stripe|@sendgrid\/mail|nodemailer|twilio|@sentry\/.*|firebase-admin|@aws-sdk\/client-s3)$/, kind: "external", name: "servicio externo", verb: "integra" },
];
const SERVICE_IMAGES: [RegExp, string, string][] = [[/postgres|mysql|mariadb|mongo|sqlite|cockroach/i, "database", "base de datos"], [/redis|memcached|valkey/i, "cache", "caché / almacén clave-valor"], [/rabbitmq|kafka|nats|activemq|redpanda/i, "queue", "cola / broker"]];

const sha = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 12);
const dirOf = (rel: string) => (posix.dirname(rel) === "." ? "" : posix.dirname(rel));

class B {
  nodes = new Map<string, GraphNode>();
  edges = new Map<string, GraphEdge>();
  evidence = new Map<string, Evidence>();
  warnings: string[] = [];
  constructor(private hashes: Map<string, string>) {}
  ev(rel: string, start: number, end: number, ruleId: string, basis: Evidence["basis"], extractor = "arch"): string {
    const id = `ev_${sha(`${rel}|${start}|${end}|${ruleId}`)}`;
    if (!this.evidence.has(id)) this.evidence.set(id, { id, relativePath: rel, startLine: start, endLine: Math.max(start, end), fileHash: this.hashes.get(rel) ?? "", basis, extractor, ruleId });
    return id;
  }
  node(n: GraphNode) {
    const cur = this.nodes.get(n.id);
    if (!cur) this.nodes.set(n.id, n);
    else for (const e of n.evidenceIds) if (!cur.evidenceIds.includes(e)) cur.evidenceIds.push(e);
    return this.nodes.get(n.id)!;
  }
  edge(source: string, target: string, relation: string, label: string, assertion: Assertion, ev: string, reason?: string) {
    const id = `e_${sha(`${source}|${relation}|${target}`)}`;
    const cur = this.edges.get(id);
    if (!cur) this.edges.set(id, { id, source, target, relation, label, assertion, evidenceIds: [ev], ...(reason ? { inferenceReason: reason } : {}) });
    else if (!cur.evidenceIds.includes(ev) && cur.evidenceIds.length < 12) cur.evidenceIds.push(ev);
  }
}

const lineOfKey = (text: string, key: string): number => {
  const i = text.indexOf(`"${key}"`);
  return i < 0 ? 1 : text.slice(0, i).split("\n").length;
};

export function buildArchGraph(files: ArchFile[], code: CodeSpecs[], docs: ArchFile[]): GraphParts {
  const b = new B(new Map([...files, ...docs].map((f) => [f.rel, f.hash])));
  const pkgs = new Map<string, { id: string; dir: string; name: string; deps: Record<string, string>; rel: string }>();

  // ---- package.json: apps / packages and their declared dependencies ----
  for (const f of files.filter((x) => posix.basename(x.rel) === "package.json")) {
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(f.text);
    } catch {
      b.warnings.push(tr("{rel}: JSON inválido, no se leyó.", { rel: f.rel }));
      continue;
    }
    const dir = dirOf(f.rel);
    const name = typeof j.name === "string" ? j.name : dir || tr("(raíz)");
    const id = `pkg:${dir || "."}`;
    const isApp = !!(j.main || j.bin || (j.scripts && typeof j.scripts === "object" && ((j.scripts as Record<string, string>).start || (j.scripts as Record<string, string>).dev)));
    const deps = { ...((j.dependencies as Record<string, string>) ?? {}), ...((j.devDependencies as Record<string, string>) ?? {}) };
    pkgs.set(dir, { id, dir, name, deps: (j.dependencies as Record<string, string>) ?? {}, rel: f.rel });
    b.node({ id, kind: isApp ? "app" : "package", label: name, summary: tr("{v} declarado en {rel}{v2}.", { v: isApp ? tr("Aplicación") : tr("Paquete"), rel: f.rel, v2: typeof j.description === "string" ? `: ${j.description}` : "" }), summarySource: "static", assertion: "declared", evidenceIds: [b.ev(f.rel, 1, f.lines, "package-manifest", "config", "manifest")] });
    void deps;
  }
  // workspace links: a package declaring another workspace package as dependency
  for (const p of pkgs.values()) {
    for (const [dep] of Object.entries(p.deps)) {
      const t = [...pkgs.values()].find((q) => q.name === dep && q !== p);
      if (t) b.edge(p.id, t.id, "depends-on", tr("declara dependencia de"), "declared", b.ev(p.rel, lineOfKey(files.find((f) => f.rel === p.rel)!.text, dep), lineOfKey(files.find((f) => f.rel === p.rel)!.text, dep), "package-dependency", "config", "manifest"));
    }
  }
  const owner = (rel: string) => {
    let d = dirOf(rel);
    for (;;) {
      if (pkgs.has(d)) return pkgs.get(d)!;
      if (!d) return null;
      d = dirOf(d);
    }
  };

  // ---- identified in code: a known client package imported by files of a package ----
  const seenDeclared = new Set<string>();
  for (const c of code) {
    const p = owner(c.rel);
    if (!p) continue;
    for (const s of c.specs) {
      if (s.typeOnly) continue;
      const root = s.spec.startsWith("@") ? s.spec.split("/").slice(0, 2).join("/") : s.spec.split("/")[0];
      const res = RESOURCES.find((r) => r.pkgs.test(root) || r.pkgs.test(s.spec));
      if (!res) continue;
      const rid = `res:${p.dir || "."}:${res.kind}:${root}`;
      const evId = b.ev(c.rel, s.line, s.line, "client-import", "code", "js-ts");
      const fresh = !b.nodes.has(rid);
      b.node({ id: rid, kind: res.kind, label: root, summary: tr("Cliente «{root}» importado en el código ({name}). El import muestra que el código incluye el cliente; no dice qué datos mueve ni con qué propósito.", { root, name: tr(res.name) }), summarySource: "static", assertion: "static", evidenceIds: [evId], parentId: undefined });
      b.edge(p.id, rid, "uses", res.verb === "consulta" ? tr("usa (cliente importado)") : tr("usa (cliente importado)"), "static", evId);
      if (fresh && res.kind === "cache") {
        const n = b.nodes.get(rid)!;
        n.summary += tr(" Que sea una caché es una inferencia por el paquete, no algo que el código declare.");
      }
    }
  }
  // declared but unused: shown as a declared node, never as a connection
  for (const p of pkgs.values()) {
    const text = files.find((f) => f.rel === p.rel)!.text;
    for (const dep of Object.keys(p.deps)) {
      const res = RESOURCES.find((r) => r.pkgs.test(dep));
      if (!res || res.kind === "http-client") continue;
      const used = [...b.nodes.keys()].some((k) => k.startsWith(`res:${p.dir || "."}:`) && k.endsWith(`:${dep}`));
      if (used || seenDeclared.has(`${p.id}:${dep}`)) continue;
      seenDeclared.add(`${p.id}:${dep}`);
      const line = lineOfKey(text, dep);
      b.node({ id: `dep:${p.dir || "."}:${dep}`, kind: "declared-dependency", label: dep, summary: tr("«{dep}» figura en las dependencias de {rel}, pero ningún archivo analizado la importa. Declarar una dependencia no prueba que se use; no se dibuja una conexión.", { dep, rel: p.rel }), summarySource: "static", assertion: "declared", evidenceIds: [b.ev(p.rel, line, line, "declared-dependency-unused", "config", "manifest")], parentId: p.id });
    }
  }

  // ---- Dockerfile ----
  for (const f of files.filter((x) => /(^|\/)(Dockerfile(\.[\w.-]+)?|[\w.-]*\.dockerfile)$/i.test(x.rel))) {
    const lines = f.text.split("\n");
    const from = lines.findIndex((l) => /^\s*FROM\s/i.test(l));
    const expose = lines.findIndex((l) => /^\s*EXPOSE\s/i.test(l));
    const cmd = lines.findIndex((l) => /^\s*(CMD|ENTRYPOINT)\s/i.test(l));
    const dir = dirOf(f.rel);
    const id = `docker:${f.rel}`;
    const base = from >= 0 ? lines[from].replace(/^\s*FROM\s+/i, "").trim().split(/\s+/)[0] : "";
    b.node({ id, kind: "container-image", label: dir ? `${dir} (Dockerfile)` : "Dockerfile", summary: tr("Imagen definida en {rel}{v}{v2}. Describe cómo construir la imagen; no prueba que se despliegue.", { rel: f.rel, v: base ? tr(", base {base}", { base }) : "", v2: expose >= 0 ? `. ${lines[expose].trim()}` : "" }), summarySource: "static", assertion: "declared", evidenceIds: [b.ev(f.rel, 1, f.lines, "dockerfile", "config", "docker")] });
    const p = pkgs.get(dir) ?? owner(f.rel);
    if (p) b.edge(id, p.id, "packages", "empaqueta", "declared", b.ev(f.rel, cmd >= 0 ? cmd + 1 : 1, cmd >= 0 ? cmd + 1 : 1, "dockerfile-context", "config", "docker"));
  }

  // ---- Compose ----
  for (const f of files.filter((x) => /(^|\/)(docker-)?compose(\.[\w-]+)?\.ya?ml$/i.test(x.rel))) {
    const lc = new LineCounter();
    let doc;
    try {
      doc = parseDocument(f.text, { lineCounter: lc });
    } catch {
      b.warnings.push(tr("{rel}: YAML inválido, no se leyó.", { rel: f.rel }));
      continue;
    }
    if (doc.errors.length) {
      b.warnings.push(tr("{rel}: YAML con errores, la lectura puede ser incompleta.", { rel: f.rel }));
      continue;
    }
    const lineOf = (n: YNode | null | undefined) => (n && n.range ? lc.linePos(n.range[0]).line : 1);
    const services = doc.get("services", true);
    if (!isMap(services)) continue;
    const ctx = /(dev|test|local|override)/i.test(posix.basename(f.rel)) ? tr("desarrollo/test") : tr("sin entorno declarado");
    const svcId = (n: string) => `svc:${f.rel}:${n}`;
    for (const pair of services.items) {
      const name = isScalar(pair.key) ? String(pair.key.value) : "";
      const val = pair.value;
      if (!name || !isMap(val)) continue;
      const start = lineOfKey2(pair.key as YNode, lc);
      const end = val.range ? lc.linePos(val.range[1]).line : start;
      const image = val.get("image");
      const imgStr = typeof image === "string" ? image : "";
      const hit = SERVICE_IMAGES.find(([re]) => re.test(imgStr));
      b.node({ id: svcId(name), kind: hit ? hit[1] : "service", label: name, summary: tr("Servicio «{name}» de Compose ({ctx}){v}. Es una declaración de despliegue: no prueba que esté en ejecución ni en producción.", { name, ctx, v: imgStr ? tr(", imagen {imgStr}", { imgStr }) : "" }), summarySource: "static", assertion: "declared", evidenceIds: [b.ev(f.rel, start, Math.max(start, end), "compose-service", "config", "compose")] });
      const build = val.get("build");
      const buildCtx = typeof build === "string" ? build : isMap(build) && typeof build.get("context") === "string" ? (build.get("context") as string) : null;
      if (buildCtx) {
        const target = posix.normalize(posix.join(dirOf(f.rel), buildCtx));
        const p = pkgs.get(target === "." ? "" : target);
        if (p) b.edge(svcId(name), p.id, "builds", tr("construye desde"), "declared", b.ev(f.rel, start, start, "compose-build-context", "config", "compose"));
      }
      const dep = val.get("depends_on", true);
      const deps: { name: string; line: number }[] = [];
      if (isSeq(dep)) for (const it of dep.items) deps.push({ name: String(isScalar(it) ? it.value : ""), line: lineOf(it as YNode) });
      else if (isMap(dep)) for (const it of dep.items) deps.push({ name: isScalar(it.key) ? String(it.key.value) : "", line: lineOfKey2(it.key as YNode, lc) });
      for (const d of deps) if (d.name) b.edge(svcId(name), svcId(d.name), "starts-after", tr("arranca después de"), "declared", b.ev(f.rel, d.line, d.line, "compose-depends-on", "config", "compose"));
    }
  }

  // ---- docs: only as a clearly-labelled source; a mention is not a use, and a conflict is reported ----
  const mentions: Record<string, { rel: string; line: number }[]> = {};
  for (const d of docs) {
    d.text.split("\n").forEach((l, i) => {
      for (const [re, key] of [[/\b(postgres(ql)?)\b/i, "PostgreSQL"], [/\bmysql\b/i, "MySQL"], [/\bmongo(db)?\b/i, "MongoDB"], [/\bredis\b/i, "Redis"], [/\brabbitmq\b/i, "RabbitMQ"], [/\bkafka\b/i, "Kafka"]] as [RegExp, string][]) {
        if (re.test(l)) (mentions[key] ??= []).push({ rel: d.rel, line: i + 1 });
      }
    });
  }
  const dbDocs = ["PostgreSQL", "MySQL", "MongoDB"].filter((k) => mentions[k]);
  const dbNodes = [...b.nodes.values()].filter((n) => n.kind === "database");
  const dbConfigured = new Set<string>(dbNodes.map((n) => (/postgres|pg/i.test(n.label + n.summary) ? "PostgreSQL" : /mysql|maria/i.test((n.label + n.summary)) ? "MySQL" : /mongo/i.test(n.label + n.summary) ? "MongoDB" : "")).filter(Boolean));
  if (dbDocs.length && dbConfigured.size && !dbDocs.some((k) => dbConfigured.has(k))) {
    b.warnings.push(tr("Contradicción: la documentación menciona {v} y la configuración/código apunta a {v2}. Las dos evidencias están en el diagrama.", { v: dbDocs.join(", "), v2: [...dbConfigured].join(", ") }));
  }
  for (const [key, ms] of Object.entries(mentions)) {
    const m = ms[0];
    const id = `doc:${key}`;
    b.node({ id, kind: "documented", label: tr("{key} (documentado)", { key }), summary: tr("La documentación menciona {key} ({n} vez/veces). Una mención no prueba que el proyecto lo use.", { key, n: ms.length }), summarySource: "static", assertion: "declared", evidenceIds: [b.ev(m.rel, m.line, m.line, "doc-mention", "docs", "docs")] });
  }

  const nodes = [...b.nodes.values()].sort((a, c) => (a.id < c.id ? -1 : 1));
  const ids = new Set(nodes.map((n) => n.id));
  const edges = [...b.edges.values()].filter((e) => ids.has(e.source) && ids.has(e.target)).sort((a, c) => (a.id < c.id ? -1 : 1));
  const used = new Set([...nodes.flatMap((n) => n.evidenceIds), ...edges.flatMap((e) => e.evidenceIds)]);
  const evidence = [...b.evidence.values()].filter((e) => used.has(e.id)).sort((a, c) => (a.id < c.id ? -1 : 1));
  return { nodes, edges, evidence, warnings: b.warnings };
}

function lineOfKey2(k: YNode, lc: LineCounter): number {
  return k && k.range ? lc.linePos(k.range[0]).line : 1;
}
void parseYaml;
