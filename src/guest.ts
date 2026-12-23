// What vxdock does inside a machine, all of it through vxinit.
import { gunzipSync } from "node:zlib";
import type { Client, MachineId } from "virtax";
import { type Entry, frames, framesToTar } from "./tar.ts";
import { Refusal } from "./types.ts";
import { VXINIT } from "./vxinit.ts";

export const INIT = "/.vxdock/vxinit";
export const GO = "/.vxdock/go";
export const vxinit = (): Uint8Array => new Uint8Array(gunzipSync(Buffer.from(VXINIT, "base64")));

/** Where vxinit leaves how the command ended, and what its last line in the log begins with. */
export const ENDED = "/.vxdock/ended";
const MARK = "\u0001vxdock ended ";

/** What vxinit says in a line of the log: how the command ended, after what it wrote last without a newline. */
export function endingIn(line: string): { before: string; code: number } | undefined {
  const at = line.lastIndexOf(MARK);
  const code = at < 0 ? "" : line.slice(at + MARK.length);
  return /^\d{1,3}$/.test(code) ? { before: line.slice(0, at), code: Number(code) } : undefined;
}

/** By number: an image need not have a list of its users. */
export const ROOT = "0";
/** The most sent into a machine in one message. */
const PIECE = 256 * 1024;

/** What the kept exec that is a session container's process is called. */
export const MAIN = "vxdock-main";

export class Guest {
  private readonly cluster: Client;
  constructor(cluster: Client) { this.cluster = cluster; }

  async unpack(machine: MachineId, entries: Entry[]): Promise<void> {
    const process = await this.cluster.machine.spawn(machine, [INIT, "unpack"], { user: ROOT, cwd: "/" });
    const errors = Array.fromAsync(process.errors);
    // In pieces: what is too large for one message of the API is not sent at all.
    const all = frames(entries);
    try {
      for (let at = 0; at < all.length; at += PIECE) await process.write(all.subarray(at, at + PIECE));
      await process.end();
    } catch { /* It stopped reading, and says why. */ }
    const exit = await process.exit;
    if (!("code" in exit) || exit.code !== 0) throw new Refusal(500, Buffer.concat(await errors).toString().trim() || "the files could not be written");
  }

  /** The tar of a path of the machine, as it comes. */
  async *pack(machine: MachineId, path?: string): AsyncGenerator<Buffer> {
    const command = path === undefined ? [INIT, "export"] : [INIT, "pack", path];
    const process = await this.cluster.machine.spawn(machine, command, { user: ROOT, cwd: "/" });
    try {
      await process.end();
      yield* framesToTar(process.output);
    } finally {
      await process.close().catch(() => undefined);
    }
  }

  async stat(machine: MachineId, path: string) {
    const found = await this.cluster.machine.fs.stat(machine, path, { user: ROOT }).catch(() => undefined);
    if (found === undefined) throw new Refusal(404, `Could not find the file ${path} in container`);
    return found;
  }

  /** Sends a signal to the container's command, by way of the vxinit over it. */
  async signal(machine: MachineId, number: number): Promise<void> {
    const as = { 9: 64, 19: 63 }[number] ?? number;
    const done = await this.cluster.machine.exec(machine, [INIT, "kill", String(as), "1"], { user: ROOT, cwd: "/" });
    if (done.code !== 0) throw new Error(`signal ${number} was not sent: ${Buffer.from(done.errors).toString().trim()}`);
  }

  async open(machine: MachineId): Promise<void> {
    await this.cluster.machine.fs.write(machine, GO, "", { user: ROOT });
  }
}
