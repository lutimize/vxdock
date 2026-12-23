// What a container's process wrote, kept to be read again, and everyone who reads it.
import { EventEmitter } from "node:events";
import type { Writable } from "node:stream";

export type Stream = 1 | 2;
export interface Said { at: Date; stream: Stream; bytes: Uint8Array }

/** The most of a container's output the daemon keeps. */
export const KEPT = 8 * 1024 * 1024;

export class Hub {
  readonly said: Said[] = [];
  private size = 0;
  private readonly events = new EventEmitter().setMaxListeners(0);
  over = false;

  say(said: Said): void {
    this.said.push(said);
    this.size += said.bytes.length;
    while (this.size > KEPT && this.said.length > 1) this.size -= this.said.shift()!.bytes.length;
    this.events.emit("said", said);
  }
  end(): void {
    if (this.over) return;
    this.over = true;
    this.events.emit("over");
  }

  /** Calls `each` with what is kept, when `past`, and what comes; resolves when it is over or `signal` says so. */
  read(each: (said: Said) => void, { past, follow, signal }: { past: Said[]; follow: boolean; signal?: AbortSignal }): Promise<void> {
    for (const said of past) each(said);
    if (!follow || this.over) return Promise.resolve();
    return new Promise((done) => {
      const stop = () => {
        this.events.off("said", each);
        this.events.off("over", stop);
        signal?.removeEventListener("abort", stop);
        done();
      };
      this.events.on("said", each);
      this.events.on("over", stop);
      signal?.addEventListener("abort", stop);
      if (signal?.aborted) stop();
    });
  }
}

/** The last `n` lines of what was said. */
export function lastLines(said: Said[], n: number): Said[] {
  if (n <= 0) return [];
  let left = n;
  for (let at = said.length - 1; at >= 0; at--) {
    const bytes = Buffer.from(said[at]!.bytes);
    let from = bytes.length;
    if (at === said.length - 1 && bytes.at(-1) === 10) from--;
    while (from > 0) {
      const line = bytes.lastIndexOf(10, from - 1);
      if (line < 0) break;
      if (--left === 0) return [{ ...said[at]!, bytes: bytes.subarray(line + 1) }, ...said.slice(at + 1)];
      from = line;
    }
  }
  return said;
}

/** docker's frame around output that is not a terminal's. */
export function framed(stream: Stream, bytes: Uint8Array): Buffer {
  const head = Buffer.alloc(8);
  head[0] = stream;
  head.writeUInt32BE(bytes.length, 4);
  return Buffer.concat([head, bytes]);
}

/** Waits until what was written is taken, or nobody is left to take it. */
export function drained(to: Writable): Promise<void> {
  if (to.destroyed || !to.writableNeedDrain) return Promise.resolve();
  return new Promise((done) => {
    const over = () => { to.off("drain", over).off("close", over); done(); };
    to.on("drain", over).on("close", over);
  });
}
