import { BrowserWindow, Notification, type WebContents } from "electron";
import { NativeDedupe } from "../notify/crossWindow";

// System notifications for FL-06. The renderer decides WHETHER and WHAT (src/notify); this only shows a notification it was handed,
// restores/focuses the window when the person clicks it, and tells the renderer which one was clicked. It never runs a command, never
// resumes a session, never writes to a terminal and never changes anything in a repository. Notifications are silent unless the person turned sound on.

export interface NativePayload { id: string; title: string; body: string; /** Stable identity for the cross-window dedupe; empty for the synthetic test. */ key: string }

const dedupe = new NativeDedupe();

const MAX = 6;
const live = new Set<Notification>(); // a Notification that is garbage-collected stops delivering its click

const clip = (v: unknown, n: number): string => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, n) : "");

export const nativeSupported = (): boolean => {
  try { return Notification.isSupported(); } catch { return false; }
};

/** Shows one notification. Resolves false when the system could not show it (unsupported or it failed), so the renderer stops trying. */
export function showNative(sender: WebContents | null, raw: unknown, options: { sound?: boolean; onClick?: () => void } = {}): Promise<boolean> {
  const p = (raw ?? {}) as Partial<NativePayload>;
  const payload: NativePayload = { id: clip(p.id, 400), title: clip(p.title, 120), body: clip(p.body, 240), key: clip(p.key, 900) };
  if (!payload.title || !nativeSupported()) return Promise.resolve(false);
  // Another window of this app already showed this very notification: the desktop must not get it twice (it reports "shown").
  if (dedupe.isDuplicate(payload.key, Date.now())) return Promise.resolve(true);
  return new Promise((resolve) => {
    let n: Notification;
    try {
      n = new Notification({ title: payload.title, body: payload.body, silent: !options.sound });
    } catch {
      return resolve(false);
    }
    live.add(n);
    while (live.size > MAX) { const old = live.values().next().value as Notification; live.delete(old); try { old.close(); } catch { /* already gone */ } }
    const done = () => live.delete(n);
    n.on("click", () => {
      done();
      if (options.onClick) return options.onClick();
      if (!sender) return;
      const win = BrowserWindow.fromWebContents(sender);
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }
      if (!sender.isDestroyed()) sender.send("notify:click", payload.id);
    });
    n.on("close", done);
    n.on("failed", () => { done(); resolve(false); });
    n.on("show", () => resolve(true));
    try { n.show(); } catch { done(); resolve(false); }
    setTimeout(() => resolve(true), 1500); // some platforms emit no "show": do not leave the caller waiting
  });
}
