// Which folder a launch asked to open (`matecode .`, `mateide ~/repo`). No Electron here: it is unit tested.
import { statSync } from "node:fs";
import { resolve } from "node:path";

const isDir = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/**
 * The first argument that is an existing folder, as an absolute path, or null. Switches are skipped. `defaultApp` is true when
 * running from source (`electron . <folder>`), where the app's own folder comes before the person's arguments.
 */
export function folderArg(argv: string[], cwd: string, defaultApp: boolean): string | null {
  const args = argv.slice(1).filter((a) => !a.startsWith("-"));
  for (const a of defaultApp ? args.slice(1) : args) {
    const full = resolve(cwd, a);
    if (isDir(full)) return full;
  }
  return null;
}
