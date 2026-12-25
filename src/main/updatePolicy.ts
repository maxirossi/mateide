// How this copy of MateIDE can be updated. No Electron here: it is unit tested.

/** install: download and install from the app. manual: only say there is a new version. off: run from source. */
export type UpdateMode = "install" | "manual" | "off";

export function updateMode(c: { packaged: boolean; platform: string; appImage: boolean; packageType: string | null }): UpdateMode {
  if (!c.packaged) return "off";
  if (c.platform === "win32") return "install";
  // macOS only installs updates for apps signed with an Apple certificate, which these builds do not have.
  if (c.platform === "linux" && (c.appImage || c.packageType === "deb")) return "install";
  return "manual";
}
