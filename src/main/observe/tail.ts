import { open, stat } from "node:fs/promises";

// Incremental reader for an append-only JSONL file. It remembers a byte offset and hands back only complete lines:
//  - a line still being written stays in `rest` until its newline arrives (nothing is parsed half-way);
//  - the split happens on the 0x0A byte, so a multi-byte UTF-8 character cut between two reads is never decoded in halves;
//  - a smaller file, another inode or a different beginning means the file was truncated or replaced: the caller starts over;
//  - a very long file is attached from its end (head + tail window) instead of being read whole.
// All I/O is async and bounded per call, so the main process is never blocked by a big transcript.

export const LIMITS = {
  /** Up to this size a file is read from the start. */
  fullBelow: 8 * 1024 * 1024,
  /** Bigger files: this much of the beginning (start time, cwd, first prompt)... */
  head: 64 * 1024,
  /** ...and this much of the end. */
  tail: 4 * 1024 * 1024,
  /** At most this many new bytes per call; the rest comes on the next tick. */
  perCall: 8 * 1024 * 1024,
  chunk: 1024 * 1024,
  /** A "line" longer than this has no newline in sight: drop it instead of holding it in memory. */
  maxLine: 16 * 1024 * 1024,
};

export interface TailState {
  ino: number;
  /** Bytes of the file consumed so far (complete lines plus `rest`). */
  offset: number;
  rest: Buffer;
  /** The first bytes of the file, to notice a file that was replaced by a different one. */
  fingerprint: string;
}

export type TailRead =
  | { kind: "ok"; state: TailState; lines: string[]; reset: boolean; partial: boolean; /** Lines that come before the jump from the head to the tail window; null when the read is contiguous. */ gapAfter: number | null; size: number; mtimeMs: number; changed: boolean }
  | { kind: "gone" }
  | { kind: "unreadable"; error: string };

async function readRange(fh: Awaited<ReturnType<typeof open>>, start: number, end: number, chunk: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let pos = start;
  while (pos < end) {
    const buf = Buffer.allocUnsafe(Math.min(chunk, end - pos));
    const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
    if (bytesRead === 0) break;
    parts.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    pos += bytesRead;
  }
  return Buffer.concat(parts);
}

/** Splits already-read bytes into complete lines; what follows the last newline is returned as `rest`. */
export function splitLines(carry: Buffer, chunk: Buffer, maxLine = LIMITS.maxLine): { lines: string[]; rest: Buffer } {
  const all = carry.length ? Buffer.concat([carry, chunk]) : chunk;
  const last = all.lastIndexOf(0x0a);
  if (last < 0) return { lines: [], rest: all.length > maxLine ? Buffer.alloc(0) : all };
  const rest = all.subarray(last + 1);
  const lines = all.subarray(0, last).toString("utf8").split("\n").filter((l) => l.length > 0);
  return { lines, rest: rest.length > maxLine ? Buffer.alloc(0) : Buffer.from(rest) };
}

const fingerprintOf = (b: Buffer) => b.subarray(0, 64).toString("hex");

export async function tailRead(path: string, prev: TailState | null, lim = LIMITS): Promise<TailRead> {
  let st;
  try {
    st = await stat(path);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "gone" } : { kind: "unreadable", error: String((e as Error).message) };
  }
  // Nothing appended and the same file: no need to open it at all (the common case on every idle tick).
  if (prev && prev.ino === st.ino && st.size === prev.offset) return { kind: "ok", state: prev, lines: [], reset: false, partial: false, gapAfter: null, size: st.size, mtimeMs: st.mtimeMs, changed: false };
  let fh;
  try {
    fh = await open(path, "r");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "gone" } : { kind: "unreadable", error: String((e as Error).message) };
  }
  try {
    const size = st.size;
    let state = prev;
    let reset = false;
    if (state) {
      if (state.ino !== st.ino || size < state.offset) {
        state = null;
        reset = true;
      } else if (size === state.offset) {
        return { kind: "ok", state, lines: [], reset: false, partial: false, gapAfter: null, size, mtimeMs: st.mtimeMs, changed: false };
      } else {
        const head = await readRange(fh, 0, Math.min(64, size), 64);
        if (fingerprintOf(head) !== state.fingerprint && state.offset >= head.length) {
          state = null;
          reset = true;
        }
      }
    }
    if (!state) {
      if (size <= lim.fullBelow) {
        const buf = await readRange(fh, 0, size, lim.chunk);
        const { lines, rest } = splitLines(Buffer.alloc(0), buf, lim.maxLine);
        return { kind: "ok", state: { ino: st.ino, offset: buf.length, rest, fingerprint: fingerprintOf(buf) }, lines, reset, partial: false, gapAfter: null, size, mtimeMs: st.mtimeMs, changed: true };
      }
      // A long file: the beginning for the facts that only live there, then the end where the present is.
      const headBuf = await readRange(fh, 0, lim.head, lim.chunk);
      const headEnd = headBuf.lastIndexOf(0x0a);
      const headLines = headEnd < 0 ? [] : headBuf.subarray(0, headEnd).toString("utf8").split("\n").filter(Boolean);
      const from = Math.max(lim.head, size - lim.tail);
      const tailBuf = await readRange(fh, from, size, lim.chunk);
      const firstNl = tailBuf.indexOf(0x0a);
      const body = firstNl < 0 ? Buffer.alloc(0) : tailBuf.subarray(firstNl + 1); // the first line of the window is cut: drop it
      const { lines, rest } = splitLines(Buffer.alloc(0), body, lim.maxLine);
      return { kind: "ok", state: { ino: st.ino, offset: from + tailBuf.length, rest, fingerprint: fingerprintOf(headBuf) }, lines: [...headLines, ...lines], reset, partial: true, gapAfter: headLines.length, size, mtimeMs: st.mtimeMs, changed: true };
    }
    const end = Math.min(size, state.offset + lim.perCall);
    const buf = await readRange(fh, state.offset, end, lim.chunk);
    const { lines, rest } = splitLines(state.rest, buf, lim.maxLine);
    return { kind: "ok", state: { ino: state.ino, offset: state.offset + buf.length, rest, fingerprint: state.fingerprint }, lines, reset: false, partial: false, gapAfter: null, size, mtimeMs: st.mtimeMs, changed: buf.length > 0 };
  } catch (e) {
    return { kind: "unreadable", error: String((e as Error).message) };
  } finally {
    await fh.close().catch(() => undefined);
  }
}
