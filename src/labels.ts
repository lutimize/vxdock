// What vxdock knows is kept in labels on the cluster's own things and nowhere
// else: a daemon that is killed, or moved to another host, has lost nothing.
import { deflateRawSync, inflateRawSync } from "node:zlib";

/** virtax allows 64 labels of 255 characters on a thing (cluster/src/apply.rs, LIMITS). */
export const VALUE = 255;
export const LABELS = 64;

export const KIND = "vxdock.kind";
export const ID = "vxdock.id";
export const NAME = "vxdock.name";

export class TooLarge extends Error {}

/** Spreads a JSON value over as many labels as it needs: `key.0`, `key.1`, ... */
export function pack(key: string, value: unknown): Record<string, string> {
  const text = deflateRawSync(JSON.stringify(value), { level: 9 }).toString("base64");
  const out: Record<string, string> = {};
  for (let at = 0, n = 0; at < text.length; at += VALUE, n++) out[`${key}.${n}`] = text.slice(at, at + VALUE);
  return out;
}

export function unpack<T>(labels: Readonly<Record<string, string>> | undefined, key: string): T | undefined {
  let text = "";
  for (let n = 0; labels?.[`${key}.${n}`] !== undefined; n++) text += labels[`${key}.${n}`];
  return text === "" ? undefined : (JSON.parse(inflateRawSync(Buffer.from(text, "base64")).toString()) as T);
}

export function within(labels: Record<string, string>): Record<string, string> {
  const count = Object.keys(labels).length;
  if (count > LABELS) throw new TooLarge(`the configuration is too large to be kept in labels: ${count} of at most ${LABELS}`);
  return labels;
}
