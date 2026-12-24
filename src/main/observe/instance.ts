import { app } from "electron";
import { join } from "node:path";
import { Observer } from "./service";
import { createStopStore } from "./stops";

// The app's single observer. The worktree resolver is registered by workspaces.ts, which owns the git inventory.
export const observer = new Observer({ stops: createStopStore(() => join(app.getPath("userData"), "observe-stops.json")) });
