import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { t } from "../i18n/index.ts";

// "Buscar archivos": a Ctrl+P style finder under the branch picker. Results float over the content only while typing;
// the chosen file opens in the right-hand pane (see FilePane), so the terminal stays visible.

const MAX_RESULTS = 60;

/** Higher is better; null when the term does not match as an ordered subsequence. */
function scoreTerm(path: string, lower: string, term: string): number | null {
  const base = lower.slice(lower.lastIndexOf("/") + 1);
  const at = base.indexOf(term);
  if (at >= 0) return 1000 - at * 5 - base.length + (at === 0 ? 200 : 0); // inside the file name: the best case
  const inPath = lower.indexOf(term);
  if (inPath >= 0) return 500 - inPath - path.length / 4;
  let i = 0;
  let gaps = 0;
  let last = -2;
  for (const ch of term) {
    const j = lower.indexOf(ch, i);
    if (j < 0) return null;
    if (j !== last + 1) gaps++;
    last = j;
    i = j + 1;
  }
  return 100 - gaps * 8 - path.length / 8;
}

export function rank(files: string[], query: string): string[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];
  const scored: { f: string; s: number }[] = [];
  for (const f of files) {
    const lower = f.toLowerCase();
    let total = 0;
    let ok = true;
    for (const t of terms) {
      const s = scoreTerm(f, lower, t);
      if (s === null) {
        ok = false;
        break;
      }
      total += s;
    }
    if (ok) scored.push({ f, s: total });
  }
  return scored.sort((a, b) => b.s - a.s || a.f.localeCompare(b.f)).slice(0, MAX_RESULTS).map((x) => x.f);
}

// One index per repo+branch, built in the background as soon as the repo opens (like VS Code) and refreshed quietly on focus.
const STALE_MS = 30_000;
const index = new Map<string, { files: string[]; at: number }>();
const pending = new Map<string, Promise<string[]>>();

function fetchIndex(root: string, branch: string | null): Promise<string[]> {
  const key = `${root}\0${branch}`;
  const running = pending.get(key);
  if (running) return running;
  const p = (async () => {
    if (typeof window.mate.repoFiles !== "function") throw new Error(t("Reiniciá la app para activar la búsqueda de archivos."));
    const r = await window.mate.repoFiles(root, branch);
    if (!r.ok) throw new Error(r.error);
    index.set(key, { files: r.files, at: Date.now() });
    return r.files;
  })().finally(() => pending.delete(key));
  pending.set(key, p);
  return p;
}

/** The repo file a piece of terminal text points at (`docs/a.md`, `./a.md:12`, an absolute path, a unique file name…), or null. */
export async function resolveRepoFile(root: string, branch: string | null, text: string, opts?: { loose?: boolean }): Promise<string | null> {
  let c = text.trim().replace(/^[`'"(\[<@]+|[`'")\]>.,;:]+$/g, "");
  c = c.replace(/#L\d+.*$/, "").replace(/:\d+(?::\d+)?$/, "");
  if (!c || /\s/.test(c) || c.length > 400) return null;
  if (c.startsWith(root + "/")) c = c.slice(root.length + 1);
  c = c.replace(/^\.\//, "");
  let list: string[];
  try {
    list = index.get(`${root}\0${branch}`)?.files ?? (await fetchIndex(root, branch));
  } catch {
    return null;
  }
  if (list.includes(c)) return c;
  const tail = list.filter((f) => f.endsWith(`/${c}`));
  if (tail.length === 1) return tail[0];
  // Loose (word under the cursor): a class name without extension (`NotifyGoiarAdapterTest`) matches the one file called that.
  if (opts?.loose && tail.length === 0 && /^[A-Za-z_][\w$]{3,}$/.test(c)) {
    const same = list.filter((f) => /\.(java|kt|ts|tsx|js|jsx|py|go|rb|cs|sql|md|ya?ml|json)$/i.test(f) && f.slice(f.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "") === c);
    if (same.length === 1) return same[0];
  }
  return null;
}

export function QuickOpen({ root, branch, onPick }: { root: string; branch: string | null; onPick: (path: string) => void }) {
  const [files, setFiles] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [sel, setSel] = useState(0);
  const [pos, setPos] = useState({ left: 0, top: 0 });
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);

  const key = `${root}\0${branch}`;
  const load = useCallback(() => {
    fetchIndex(root, branch).then(
      (f) => {
        setError(null);
        setFiles(f);
      },
      (e: unknown) => {
        setFiles((cur) => cur ?? []);
        setError(e instanceof Error ? e.message : String(e));
      },
    );
  }, [root, branch]);
  // Build the index right away (not on first keystroke), and again whenever the repo or branch changes.
  useEffect(() => {
    setQ("");
    setError(null);
    setFiles(index.get(key)?.files ?? null);
    load();
  }, [key, load]);

  // Ctrl+P from anywhere (the terminal lets it through, see Terminal.tsx).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.code === "KeyP") {
        e.preventDefault();
        input.current?.focus();
        input.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const results = useMemo(() => (files ? rank(files, q) : []), [files, q]);
  useEffect(() => setSel(0), [q]);
  useEffect(() => {
    list.current?.children[sel]?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  const reposition = () => {
    const r = input.current?.getBoundingClientRect();
    if (r) setPos({ left: r.right + 6, top: r.top });
  };
  const choose = (path: string) => {
    onPick(path);
    setOpen(false);
    input.current?.blur();
  };

  return (
    <div className="quickopen">
      <input
        ref={input}
        className="search"
        placeholder={t("Buscar archivos… (Ctrl+P)")}
        value={q}
        spellCheck={false}
        onFocus={() => {
          reposition();
          setOpen(true);
          const hit = index.get(key);
          if (!hit || Date.now() - hit.at > STALE_MS) load(); // keeps showing the old list while it refreshes
        }}
        onBlur={() => setOpen(false)}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            if (results.length) setSel((s) => (s + (e.key === "ArrowDown" ? 1 : results.length - 1)) % results.length);
          } else if (e.key === "Enter" && results[sel]) {
            e.preventDefault();
            choose(results[sel]);
          } else if (e.key === "Escape") {
            setOpen(false);
            input.current?.blur();
          }
        }}
      />
      {open && q.trim() && (
        <div className="qo-pop" style={{ left: pos.left, top: pos.top }} onMouseDown={(e) => e.preventDefault()}>
          {files === null && !error && <p className="muted small qo-note">{t("Indexando archivos…")}</p>}
          {error && <p className="error small qo-note">{error}</p>}
          {files !== null && !error && results.length === 0 && <p className="muted small qo-note">{t("Sin resultados.")}</p>}
          <ul ref={list}>
            {results.map((f, i) => {
              const slash = f.lastIndexOf("/");
              return (
                <li key={f} className={i === sel ? "active" : ""} onMouseEnter={() => setSel(i)} onClick={() => choose(f)} title={f}>
                  <span className="qo-name">{f.slice(slash + 1)}</span>
                  <span className="qo-dir muted">{slash >= 0 ? f.slice(0, slash) : ""}</span>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
