import ts from "typescript";

// Per-file facts of a JavaScript/TypeScript file, from its syntax tree (no regex over source, no type checker, no execution of
// the repo's code). The facts are what the file says; deciding what they prove across files happens in codeGraph.ts.
// Bump ANALYZER_VERSION whenever the shape or the rules change: cached facts and saved snapshots carry it.

export const JS_ANALYZER_VERSION = "js-ts@1";

export interface ImportName { local: string; imported: string; typeOnly: boolean }
export interface ImportFact { spec: string; line: number; typeOnly: boolean; sideEffect: boolean; dynamic: boolean; names: ImportName[]; ns: string | null; defaultName: string | null }
export interface ReexportFact { spec: string; line: number; all: boolean; typeOnly: boolean; names: { exported: string; local: string }[] }
export interface CtorParam { name: string; typeName: string | null; line: number; property: boolean; injectToken: string | null }
export interface DeclFact {
  name: string;
  /** class, function, component, hook, interface, type, enum, variable */
  kind: string;
  exported: boolean;
  isDefault: boolean;
  startLine: number;
  endLine: number;
  decorators: string[];
  /** First string argument of the class decorator (@Controller('users')). */
  decoratorArg: string | null;
  ctorParams: CtorParam[];
  /** How `kind` was decided, so the graph can say whether it is proven or a hint. */
  kindRule: string;
  methods: { name: string; startLine: number; endLine: number; decorators: { name: string; arg: string | null }[] }[];
}
export interface CallFact { owner: string | null; kind: "call" | "new" | "jsx"; root: string; chain: string[]; line: number }
export interface RouteFact { object: string; method: string; path: string; handler: { root: string; chain: string[] } | null; line: number }
export interface FileFacts {
  lines: number;
  imports: ImportFact[];
  reexports: ReexportFact[];
  decls: DeclFact[];
  calls: CallFact[];
  routes: RouteFact[];
  /** Specifiers the file imports (dynamic and static), kept for the architecture view. */
  specs: { spec: string; line: number; typeOnly: boolean }[];
  parseErrors: number;
}

const ROUTE_METHODS = new Set(["get", "post", "put", "delete", "patch", "options", "head", "all", "use"]);
const HTTP_DECORATORS = new Set(["Get", "Post", "Put", "Delete", "Patch", "Options", "Head", "All"]);

const scriptKind = (rel: string) => (/\.tsx$/i.test(rel) ? ts.ScriptKind.TSX : /\.jsx$/i.test(rel) ? ts.ScriptKind.JSX : /\.(ts|mts|cts)$/i.test(rel) ? ts.ScriptKind.TS : ts.ScriptKind.JS);

function decoratorsOf(node: ts.Node): { name: string; arg: string | null }[] {
  const mods = ts.canHaveDecorators(node) ? ts.getDecorators(node) : undefined;
  return (mods ?? []).map((d) => {
    const e = d.expression;
    if (ts.isCallExpression(e) && ts.isIdentifier(e.expression)) {
      const a = e.arguments[0];
      return { name: e.expression.text, arg: a && (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a)) ? a.text : null };
    }
    return { name: ts.isIdentifier(e) ? e.text : e.getText().slice(0, 40), arg: null };
  });
}

/** `a.b.c` → { root: "a", chain: ["b", "c"] }; anything that is not a plain property chain (calls, indexes…) → null. */
function chainOf(e: ts.Expression): { root: string; chain: string[] } | null {
  const chain: string[] = [];
  let cur: ts.Expression = e;
  while (ts.isPropertyAccessExpression(cur)) {
    chain.unshift(cur.name.text);
    cur = cur.expression;
  }
  if (ts.isIdentifier(cur)) return { root: cur.text, chain };
  if (cur.kind === ts.SyntaxKind.ThisKeyword) return { root: "this", chain };
  return null;
}

function containsJsx(node: ts.Node): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n)) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

export function extractFacts(rel: string, text: string): FileFacts {
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, scriptKind(rel));
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const endLineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1;
  const isJsxFile = /\.(tsx|jsx)$/i.test(rel);
  const facts: FileFacts = { lines: sf.getLineAndCharacterOfPosition(sf.getEnd()).line + 1, imports: [], reexports: [], decls: [], calls: [], routes: [], specs: [], parseErrors: ((sf as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics ?? []).length };

  const strOf = (e: ts.Node | undefined) => (e && (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) ? e.text : null);

  // ---- top-level statements: imports, re-exports, declarations ----
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st)) {
      const spec = strOf(st.moduleSpecifier);
      if (spec === null) continue;
      const clause = st.importClause;
      const names: ImportName[] = [];
      let ns: string | null = null;
      let defaultName: string | null = null;
      const clauseTypeOnly = !!clause?.isTypeOnly;
      if (clause?.name) defaultName = clause.name.text;
      if (clause?.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) ns = clause.namedBindings.name.text;
        else for (const el of clause.namedBindings.elements) names.push({ local: el.name.text, imported: (el.propertyName ?? el.name).text, typeOnly: clauseTypeOnly || el.isTypeOnly });
      }
      const allType = clauseTypeOnly || (names.length > 0 && names.every((n) => n.typeOnly) && !defaultName && !ns);
      facts.imports.push({ spec, line: lineOf(st), typeOnly: allType, sideEffect: !clause, dynamic: false, names, ns, defaultName });
      facts.specs.push({ spec, line: lineOf(st), typeOnly: allType });
    } else if (ts.isExportDeclaration(st) && st.moduleSpecifier) {
      const spec = strOf(st.moduleSpecifier);
      if (spec === null) continue;
      const names = st.exportClause && ts.isNamedExports(st.exportClause) ? st.exportClause.elements.map((el) => ({ exported: el.name.text, local: (el.propertyName ?? el.name).text })) : [];
      facts.reexports.push({ spec, line: lineOf(st), all: !st.exportClause || ts.isNamespaceExport(st.exportClause), typeOnly: st.isTypeOnly, names });
      facts.specs.push({ spec, line: lineOf(st), typeOnly: st.isTypeOnly });
    } else if (ts.isClassDeclaration(st) && (st.name || st.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword))) {
      const exported = !!st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      const isDefault = !!st.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
      const decs = decoratorsOf(st);
      const ctorParams: CtorParam[] = [];
      const methods: DeclFact["methods"] = [];
      for (const m of st.members) {
        if (ts.isConstructorDeclaration(m)) {
          for (const p of m.parameters) {
            const t = p.type && ts.isTypeReferenceNode(p.type) && ts.isIdentifier(p.type.typeName) ? p.type.typeName.text : null;
            const pd = decoratorsOf(p);
            const inj = pd.find((d) => d.name === "Inject");
            ctorParams.push({ name: ts.isIdentifier(p.name) ? p.name.text : "?", typeName: t, line: lineOf(p), property: !!p.modifiers?.some((mo) => [ts.SyntaxKind.PrivateKeyword, ts.SyntaxKind.ProtectedKeyword, ts.SyntaxKind.PublicKeyword, ts.SyntaxKind.ReadonlyKeyword].includes(mo.kind)), injectToken: inj ? (inj.arg ?? "(token)") : null });
          }
        } else if ((ts.isMethodDeclaration(m) || ts.isPropertyDeclaration(m)) && m.name && ts.isIdentifier(m.name)) {
          methods.push({ name: m.name.text, startLine: lineOf(m), endLine: endLineOf(m), decorators: decoratorsOf(m) });
        }
      }
      facts.decls.push({ name: st.name?.text ?? "default", kind: "class", exported: exported || isDefault, isDefault, startLine: lineOf(st), endLine: endLineOf(st), decorators: decs.map((d) => d.name), decoratorArg: decs[0]?.arg ?? null, ctorParams, kindRule: "class-declaration", methods });
    } else if (ts.isFunctionDeclaration(st) && (st.name || st.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword))) {
      const exported = !!st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      const isDefault = !!st.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
      const name = st.name?.text ?? "default";
      const comp = isJsxFile && /^[A-Z]/.test(name) && !!st.body && containsJsx(st.body);
      const hook = /^use[A-Z0-9]/.test(name);
      facts.decls.push({ name, kind: comp ? "component" : hook ? "hook" : "function", exported: exported || isDefault, isDefault, startLine: lineOf(st), endLine: endLineOf(st), decorators: [], decoratorArg: null, ctorParams: [], kindRule: comp ? "react-jsx-component" : hook ? "hook-naming" : "function-declaration", methods: [] });
    } else if (ts.isVariableStatement(st)) {
      const exported = !!st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name)) continue;
        const init = d.initializer;
        const fn = init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) ? init : null;
        const wrapped = init && ts.isCallExpression(init) ? init.arguments.find((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a)) : undefined;
        const name = d.name.text;
        const body = fn ?? (wrapped as ts.Node | undefined);
        const comp = isJsxFile && /^[A-Z]/.test(name) && !!body && containsJsx(body);
        const hook = /^use[A-Z0-9]/.test(name) && !!(fn || wrapped);
        facts.decls.push({ name, kind: comp ? "component" : hook ? "hook" : fn ? "function" : "variable", exported, isDefault: false, startLine: lineOf(d), endLine: endLineOf(d), decorators: [], decoratorArg: null, ctorParams: [], kindRule: comp ? "react-jsx-component" : hook ? "hook-naming" : fn ? "arrow-function" : "variable", methods: [] });
      }
    } else if (ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isEnumDeclaration(st)) {
      const exported = !!st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      facts.decls.push({ name: st.name.text, kind: ts.isInterfaceDeclaration(st) ? "interface" : ts.isEnumDeclaration(st) ? "enum" : "type", exported, isDefault: false, startLine: lineOf(st), endLine: endLineOf(st), decorators: [], decoratorArg: null, ctorParams: [], kindRule: "type-declaration", methods: [] });
    } else if (ts.isExportAssignment(st) && !st.isExportEquals && ts.isIdentifier(st.expression)) {
      const target = facts.decls.find((d) => d.name === (st.expression as ts.Identifier).text);
      if (target) {
        target.exported = true;
        target.isDefault = true;
      }
    }
  }

  // `export { a, b as c }` (without `from`) marks local declarations as exported.
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st) && !st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const el of st.exportClause.elements) {
        const d = facts.decls.find((x) => x.name === (el.propertyName ?? el.name).text);
        if (d) {
          d.exported = true;
          if (el.name.text === "default") d.isDefault = true;
        }
      }
    }
  }

  // ---- calls, instantiations, JSX usage, route registrations, dynamic imports (with the declaration that owns them) ----
  const ownerOf = (stack: string[]) => (stack.length ? stack[stack.length - 1] : null);
  const walk = (n: ts.Node, stack: string[]) => {
    let pushed = false;
    if (ts.isClassDeclaration(n) && n.name) {
      stack.push(n.name.text);
      pushed = true;
    } else if (ts.isFunctionDeclaration(n) && n.name && n.parent === sf) {
      stack.push(n.name.text);
      pushed = true;
    } else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.parent.parent.parent === sf) {
      stack.push(n.name.text);
      pushed = true;
    }
    if (ts.isCallExpression(n)) {
      if (n.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const spec = strOf(n.arguments[0]);
        if (spec !== null) {
          facts.imports.push({ spec, line: lineOf(n), typeOnly: false, sideEffect: false, dynamic: true, names: [], ns: null, defaultName: null });
          facts.specs.push({ spec, line: lineOf(n), typeOnly: false });
        }
      } else if (ts.isIdentifier(n.expression) && n.expression.text === "require" && strOf(n.arguments[0]) !== null) {
        const spec = strOf(n.arguments[0])!;
        const decl = ts.isVariableDeclaration(n.parent) ? n.parent : null;
        const names: ImportName[] = [];
        let defaultName: string | null = null;
        if (decl && ts.isIdentifier(decl.name)) defaultName = decl.name.text;
        else if (decl && ts.isObjectBindingPattern(decl.name)) for (const el of decl.name.elements) if (ts.isIdentifier(el.name)) names.push({ local: el.name.text, imported: ts.isIdentifier(el.propertyName ?? el.name) ? ((el.propertyName ?? el.name) as ts.Identifier).text : el.name.text, typeOnly: false });
        facts.imports.push({ spec, line: lineOf(n), typeOnly: false, sideEffect: !decl, dynamic: false, names, ns: null, defaultName });
        facts.specs.push({ spec, line: lineOf(n), typeOnly: false });
      } else {
        const callee = chainOf(n.expression);
        if (callee) {
          facts.calls.push({ owner: ownerOf(stack), kind: "call", ...callee, line: lineOf(n) });
          const method = callee.chain[callee.chain.length - 1];
          const first = n.arguments[0];
          const path = strOf(first);
          if (callee.chain.length === 1 && ROUTE_METHODS.has(method) && path !== null && path.startsWith("/")) {
            const last = n.arguments[n.arguments.length - 1];
            const handler = n.arguments.length > 1 && last ? chainOf(last as ts.Expression) : null;
            facts.routes.push({ object: callee.root, method: method.toUpperCase(), path, handler, line: lineOf(n) });
          }
        }
      }
    } else if (ts.isNewExpression(n)) {
      const callee = chainOf(n.expression);
      if (callee) facts.calls.push({ owner: ownerOf(stack), kind: "new", ...callee, line: lineOf(n) });
    } else if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      const tag = n.tagName;
      if (ts.isIdentifier(tag) && /^[A-Z]/.test(tag.text)) facts.calls.push({ owner: ownerOf(stack), kind: "jsx", root: tag.text, chain: [], line: lineOf(n) });
      else if (ts.isPropertyAccessExpression(tag)) {
        const c = chainOf(tag);
        if (c && /^[A-Z]/.test(c.root)) facts.calls.push({ owner: ownerOf(stack), kind: "jsx", ...c, line: lineOf(n) });
      }
    }
    ts.forEachChild(n, (c) => walk(c, stack));
    if (pushed) stack.pop();
  };
  walk(sf, []);
  return facts;
}
