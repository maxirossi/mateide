// Order of Alembic revisions: every revision after the ones in its down_revision (and depends_on).
import { t as tr } from "../../i18n/index.ts";
import type { AlembicFile } from "./alembic";

export function orderRevisions<T extends { f: { rel: string }; py: AlembicFile }>(list: T[]): { ordered: T[]; warnings: string[]; conflicts: string[]; baselineUnknown: boolean } {
  const warnings: string[] = [];
  const conflicts: string[] = [];
  let baselineUnknown = false;
  const byId = new Map<string, T>();
  const sorted = [...list].sort((a, b) => (a.f.rel < b.f.rel ? -1 : 1));
  for (const item of sorted) {
    if (byId.has(item.py.revision)) conflicts.push(tr("Revisión {rev} repetida en {file}.", { rev: item.py.revision, file: item.f.rel }));
    else byId.set(item.py.revision, item);
  }
  const ordered: T[] = [];
  const state = new Map<string, "visiting" | "done">();
  const cycle = new Set<string>();
  const visit = (item: T) => {
    const rev = item.py.revision;
    if (state.get(rev) === "done") return;
    if (state.get(rev) === "visiting") { cycle.add(rev); return; }
    state.set(rev, "visiting");
    for (const parent of [...item.py.down, ...item.py.depends]) {
      const found = byId.get(parent);
      if (found) visit(found);
      else {
        baselineUnknown = true;
        warnings.push(tr("La revisión {rev} depende de {parent}, que no está en la carpeta.", { rev, parent }));
      }
    }
    state.set(rev, "done");
    ordered.push(item);
  };
  [...byId.values()].forEach(visit);
  if (cycle.size) conflicts.push(tr("Las revisiones forman un ciclo: {revs}.", { revs: [...cycle].join(", ") }));
  const parents = new Set([...byId.values()].flatMap((i) => i.py.down));
  const heads = [...byId.keys()].filter((r) => !parents.has(r));
  if (heads.length > 1) warnings.push(tr("Hay {n} cabezas sin unir ({heads}): el orden entre esas ramas no está definido.", { n: heads.length, heads: heads.slice(0, 4).join(", ") }));
  return { ordered, warnings, conflicts, baselineUnknown };
}
