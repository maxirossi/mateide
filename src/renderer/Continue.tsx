import { createContext } from "react";
import type { ObservedSession } from "../shared";

// What the App provides so a screen can act on the terminal and on Flujos.

export interface ContinueApi {
  /** Sessions that currently have a terminal tab. */
  inTerminal: string[];
  /** Runs a command in a new terminal tab. */
  run: (command: string, title: string, cwd?: string) => void;
  goTerminal: (sessionId: string) => void;
  /** Types an answer into the terminal of a session. With `resume`, a closed terminal is first reopened (claude --resume) and the answer is sent once Claude is up. */
  answer: (sessionId: string, text: string, resume?: { command: string; cwd: string; title: string }) => Promise<boolean>;
  openFlow: (sessionId: string) => void;
  /** Opens a new Claude terminal in `cwd` with a summary of the session pasted at its prompt (not sent: the person reviews it and presses Enter). */
  handoff: (sessionId: string, cwd: string | null, contextTokens?: number) => Promise<{ ok: boolean; message?: string }>;
  /** Sessions the observation service currently sees (empty when none or not yet loaded): used to decide whether a saved session may be resumed. */
  observed: ObservedSession[];
}

export const ContinueContext = createContext<ContinueApi | null>(null);
