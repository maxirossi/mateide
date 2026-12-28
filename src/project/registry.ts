// What MateIDE itself knows about the projects it created. Kept in the app's data folder, never in the project:
// a .mateide/project.json alone proves nothing.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AIConfig } from "../autonomous/providers/config.ts";

export interface ProjectRecord {
  id: string;
  path: string;
  template: string;
  /** Active agent ids. */
  agents: string[];
  model: string | null;
  /** Absent in projects created before providers could be chosen; null when created without AI. */
  ai?: AIConfig | null;
  numCtx: number;
  profile: "standard" | "extended";
  /** Baseline: every file MateIDE generated, with its hash. */
  manifest: Record<string, string>;
  createdAt: string;
}

export class ProjectRegistry {
  private file: string;
  constructor(file: string) {
    this.file = file;
  }

  private all(): ProjectRecord[] {
    if (!existsSync(this.file)) return [];
    try {
      const data: unknown = JSON.parse(readFileSync(this.file, "utf8"));
      return Array.isArray(data) ? (data as ProjectRecord[]) : [];
    } catch {
      return [];
    }
  }

  get(path: string): ProjectRecord | null {
    return this.all().find((p) => p.path === path) ?? null;
  }

  save(record: ProjectRecord): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify([...this.all().filter((p) => p.path !== record.path), record], null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}
