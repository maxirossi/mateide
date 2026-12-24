import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

// The one piece of state the observation layer keeps of its own: "the person stopped this session from Mate, at this time".
// Everything else is rebuilt from the transcripts. A stop is keyed by repo | worktree | session, and it only ever explains
// activity up to the moment it was recorded: a later run of the same session is not hidden by it (see view.ts).

const MAX_AGE_MS = 24 * 3600_000;
const MAX_ENTRIES = 500;

export interface StopStore {
  at(key: string): number | null;
  mark(key: string, at: number): void;
  flush(): Promise<void>;
}

interface FileShape { version: 1; stops: Record<string, number> }

/** `file` is a function so the path (userData) is resolved when first needed, not at import. null keeps everything in memory. */
export function createStopStore(file: (() => string) | null, now: () => number = Date.now): StopStore {
  const stops = new Map<string, number>();
  let loaded = false;
  let readOnly = false; // a file written by a newer version is kept as it is
  let timer: NodeJS.Timeout | null = null;
  let writing: Promise<void> = Promise.resolve();

  const load = () => {
    if (loaded) return;
    loaded = true;
    if (!file) return;
    try {
      const path = file();
      if (!existsSync(path)) return;
      const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<FileShape>;
      if (raw.version !== 1) {
        readOnly = true;
        return;
      }
      for (const [k, v] of Object.entries(raw.stops ?? {})) if (typeof v === "number" && now() - v < MAX_AGE_MS) stops.set(k, v);
    } catch {
      /* unreadable: start empty; this is only a convenience state */
    }
  };

  const write = async () => {
    if (!file || readOnly) return;
    const path = file();
    const entries = [...stops].filter(([, v]) => now() - v < MAX_AGE_MS).sort((a, b) => b[1] - a[1]).slice(0, MAX_ENTRIES);
    const body: FileShape = { version: 1, stops: Object.fromEntries(entries) };
    try {
      await mkdir(dirname(path), { recursive: true });
      const tmp = `${path}.tmp`;
      await writeFile(tmp, JSON.stringify(body));
      await rename(tmp, path); // atomic: a crash never leaves half a file
    } catch {
      /* not persisted: the stop still works for this run */
    }
  };

  return {
    at(key) {
      load();
      const v = stops.get(key);
      return v !== undefined && now() - v < MAX_AGE_MS ? v : null;
    },
    mark(key, at) {
      load();
      stops.set(key, at);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        writing = writing.then(write);
      }, 200);
      timer.unref();
    },
    async flush() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      writing = writing.then(write);
      await writing;
    },
  };
}
