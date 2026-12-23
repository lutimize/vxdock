// tar as docker speaks it, and the plainer entries vxinit speaks.
import type { Readable } from "node:stream";

export interface Entry {
  type: "f" | "d" | "l" | "h";
  name: string;
  link: string;
  mode: number;
  uid: number;
  gid: number;
  mtime: number;
  data: Buffer;
}

const BLOCK = 512;
const padded = (n: number) => Math.ceil(n / BLOCK) * BLOCK;

const text = (from: Buffer) => {
  const end = from.indexOf(0);
  return from.subarray(0, end < 0 ? from.length : end).toString();
};
const number = (from: Buffer) => {
  if ((from[0]! & 0x80) === 0) return Number.parseInt(text(from).trim() || "0", 8);
  let n = from[0]! & 0x7f;
  for (const byte of from.subarray(1)) n = n * 256 + byte;
  return n;
};
const pax = (from: Buffer) => {
  const out: Record<string, string> = {};
  for (let at = 0; at < from.length; ) {
    const space = from.indexOf(0x20, at);
    const length = Number(from.subarray(at, space).toString());
    if (space < 0 || !(length > 0)) break;
    const pair = from.subarray(space + 1, at + length - 1).toString();
    out[pair.slice(0, pair.indexOf("="))] = pair.slice(pair.indexOf("=") + 1);
    at += length;
  }
  return out;
};

export function readTar(tar: Buffer): Entry[] {
  const out: Entry[] = [];
  let next: Record<string, string> = {};
  for (let at = 0; at + BLOCK <= tar.length; ) {
    const head = tar.subarray(at, at + BLOCK);
    if (head.every((byte) => byte === 0)) break;
    const sum = head.reduce((all, byte, n) => all + (n >= 148 && n < 156 ? 32 : byte), 0);
    if (sum !== number(head.subarray(148, 156))) throw new Error("that is not a tar archive");
    const flag = String.fromCharCode(head[156]!);
    const size = next["size"] !== undefined && !"xgLK".includes(flag) ? Number(next["size"]) : number(head.subarray(124, 136));
    const data = tar.subarray(at + BLOCK, at + BLOCK + size);
    if (data.length < size) throw new Error("the tar archive is cut short");
    at += BLOCK + padded(size);
    if (flag === "x") { next = { ...next, ...pax(data) }; continue; }
    if (flag === "g") continue;
    if (flag === "L") { next["path"] = text(data); continue; }
    if (flag === "K") { next["linkpath"] = text(data); continue; }
    const prefix = text(head.subarray(257, 263)).startsWith("ustar") ? text(head.subarray(345, 500)) : "";
    const type = { "0": "f", "\0": "f", "7": "f", "1": "h", "2": "l", "5": "d" }[flag] as Entry["type"] | undefined;
    if (type !== undefined) {
      out.push({
        type,
        name: next["path"] ?? (prefix ? `${prefix}/` : "") + text(head.subarray(0, 100)),
        link: next["linkpath"] ?? text(head.subarray(157, 257)),
        mode: number(head.subarray(100, 108)) & 0o7777,
        uid: Number(next["uid"] ?? number(head.subarray(108, 116))),
        gid: Number(next["gid"] ?? number(head.subarray(116, 124))),
        mtime: Math.max(0, Math.floor(Number(next["mtime"] ?? number(head.subarray(136, 148))))),
        data: type === "f" ? data : Buffer.alloc(0),
      });
    }
    next = {};
  }
  return out;
}

function header(flag: string, entry: Omit<Entry, "data" | "type">, size: number): Buffer {
  const head = Buffer.alloc(BLOCK);
  const octal = (n: number, at: number, length: number) => head.write(n.toString(8).padStart(length - 1, "0"), at, length - 1);
  head.write(entry.name, 0, 100);
  octal(entry.mode, 100, 8);
  octal(Math.min(entry.uid, 0o7777777), 108, 8);
  octal(Math.min(entry.gid, 0o7777777), 116, 8);
  octal(Math.min(size, 0o77777777777), 124, 12);
  octal(entry.mtime, 136, 12);
  head.write("        ", 148);
  head.write(flag, 156);
  head.write(entry.link, 157, 100);
  head.write("ustar\u000000", 257, "latin1");
  head.write(`${head.reduce((all, byte) => all + byte, 0).toString(8).padStart(6, "0")}\0 `, 148);
  return head;
}

/** The header blocks of an entry, with a pax header before it when ustar cannot say it all. */
export function tarHead(entry: Omit<Entry, "data">, size: number): Buffer {
  const name = entry.type === "d" ? `${entry.name}/` : entry.name;
  const more: Record<string, string> = {};
  if (Buffer.byteLength(name) > 99) more["path"] = name;
  if (Buffer.byteLength(entry.link) > 99) more["linkpath"] = entry.link;
  if (size > 0o77777777777) more["size"] = String(size);
  if (entry.uid > 0o7777777) more["uid"] = String(entry.uid);
  if (entry.gid > 0o7777777) more["gid"] = String(entry.gid);
  const own = header({ f: "0", h: "1", l: "2", d: "5" }[entry.type], { ...entry, name }, size);
  if (Object.keys(more).length === 0) return own;
  const body = Buffer.concat(
    Object.entries(more).map(([key, value]) => {
      const rest = Buffer.byteLength(` ${key}=${value}\n`);
      let length = rest + String(rest).length;
      if (rest + String(length).length !== length) length = rest + String(length).length;
      return Buffer.from(`${length} ${key}=${value}\n`);
    }),
  );
  const filled = Buffer.alloc(padded(body.length));
  body.copy(filled);
  return Buffer.concat([header("x", { ...entry, name: "pax", link: "" }, body.length), filled, own]);
}

export const TAR_END = Buffer.alloc(BLOCK * 2);
export const tarFill = (size: number) => Buffer.alloc(padded(size) - size);

export function writeTar(entries: Entry[]): Buffer {
  return Buffer.concat([...entries.flatMap((e) => [tarHead(e, e.data.length), e.data, tarFill(e.data.length)]), TAR_END]);
}

// vxinit's entries: 40 bytes, then the name, the link and the bytes.
const HEAD = 40;

export function frames(entries: Entry[]): Buffer {
  const out: Buffer[] = [];
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const link = Buffer.from(entry.link);
    const head = Buffer.alloc(HEAD);
    head[0] = entry.type.charCodeAt(0);
    head.writeUInt32LE(entry.mode, 4);
    head.writeUInt32LE(entry.uid, 8);
    head.writeUInt32LE(entry.gid, 12);
    head.writeBigUInt64LE(BigInt(entry.mtime), 16);
    head.writeBigUInt64LE(BigInt(entry.data.length), 24);
    head.writeUInt32LE(name.length, 32);
    head.writeUInt32LE(link.length, 36);
    out.push(head, name, link, entry.data);
  }
  out.push(Buffer.alloc(HEAD));
  return Buffer.concat(out);
}

/** Turns vxinit's entries into tar as they come, holding no file whole. */
export async function* framesToTar(from: AsyncIterable<Uint8Array>): AsyncGenerator<Buffer> {
  let held = Buffer.alloc(0);
  const source = from[Symbol.asyncIterator]();
  const more = async () => {
    const { value, done } = await source.next();
    if (done) return false;
    held = held.length === 0 ? Buffer.from(value) : Buffer.concat([held, value]);
    return true;
  };
  const take = async (n: number) => {
    while (held.length < n) if (!(await more())) throw new Error("the machine's answer is cut short");
    const got = held.subarray(0, n);
    held = held.subarray(n);
    return got;
  };
  while (held.length > 0 || (await more())) {
    const head = await take(HEAD);
    const size = Number(head.readBigUInt64LE(24));
    const name = (await take(head.readUInt32LE(32))).toString();
    const link = (await take(head.readUInt32LE(36))).toString();
    const entry = {
      type: String.fromCharCode(head[0]!) as Entry["type"], name, link,
      mode: head.readUInt32LE(4), uid: head.readUInt32LE(8), gid: head.readUInt32LE(12), mtime: Number(head.readBigUInt64LE(16)),
    };
    if (name !== "") yield tarHead(entry, size);
    for (let left = size; left > 0; ) {
      if (held.length === 0) held = await take(1).then((one) => Buffer.concat([one, held]));
      const got = held.subarray(0, left);
      held = held.subarray(got.length);
      left -= got.length;
      yield got;
    }
    if (size > 0) yield tarFill(size);
  }
  yield TAR_END;
}

export async function readAll(from: Readable, most: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of from) {
    size += (part as Buffer).length;
    if (size > most) throw new Error(`more than ${most} bytes at once are not taken`);
    parts.push(part as Buffer);
  }
  return Buffer.concat(parts);
}
