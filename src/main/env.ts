import { homedir } from "node:os";
import { delimiter, join } from "node:path";

const EXTRA_DIRS = [join(homedir(), ".local", "bin"), "/usr/local/bin", "/opt/homebrew/bin", join(homedir(), ".npm-global", "bin"), join(homedir(), "bin")];

/** Desktop-launched apps get a minimal PATH, so also look where CLI installers usually put binaries. */
export function searchDirs(): string[] {
  return [...new Set([...(process.env.PATH ?? "").split(delimiter), ...EXTRA_DIRS].filter(Boolean))];
}
