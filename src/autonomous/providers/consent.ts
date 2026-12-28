// Which folders the person authorized to be sent to an external provider. Kept in MateIDE's data folder: nothing a
// project contains can add to it.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ProviderId } from "../types.ts";

export class ConsentStore {
  private file: string;
  constructor(file: string) {
    this.file = file;
  }

  private all(): string[] {
    if (!existsSync(this.file)) return [];
    try {
      const data: unknown = JSON.parse(readFileSync(this.file, "utf8"));
      return Array.isArray(data) ? data.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  }

  private write(entries: string[]) {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(`${this.file}.tmp`, JSON.stringify(entries), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }

  private key = (provider: ProviderId, root: string) => `${provider}\n${root}`;

  has(provider: ProviderId, root: string): boolean {
    return this.all().includes(this.key(provider, root));
  }
  grant(provider: ProviderId, root: string): void {
    if (!this.has(provider, root)) this.write([...this.all(), this.key(provider, root)]);
  }
  revoke(provider: ProviderId, root: string): void {
    this.write(this.all().filter((e) => e !== this.key(provider, root)));
  }
}
