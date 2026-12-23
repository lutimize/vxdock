// What an image says of itself. virtax pulls the image; it keeps the command,
// the variables, the user and the directory of it, but docker also shows the
// labels, the exposed ports, the health check and the ids, so they are read here.
import { createHash } from "node:crypto";

export interface ImageConfig {
  Env?: string[] | null;
  Cmd?: string[] | null;
  Entrypoint?: string[] | null;
  WorkingDir?: string;
  User?: string;
  ExposedPorts?: Record<string, object> | null;
  Volumes?: Record<string, object> | null;
  Labels?: Record<string, string> | null;
  StopSignal?: string;
  Healthcheck?: Health;
}
export interface Health { Test?: string[]; Interval?: number; Timeout?: number; Retries?: number; StartPeriod?: number; StartInterval?: number }
export interface Told { id: string; digest: string; pull: string; config: ImageConfig; created: string; size: number }
export interface Login { username: string; password: string }

export interface Reference { registry: string; repository: string; tag?: string; digest?: string }

/** `busybox` is docker.io/library/busybox:latest. */
export function parse(reference: string): Reference {
  const [, whole = "", digest] = /^([^@]+)(?:@(sha256:[0-9a-f]{64}))?$/.exec(reference) ?? [];
  const colon = whole.lastIndexOf(":");
  const tagged = colon > whole.lastIndexOf("/");
  const name = tagged ? whole.slice(0, colon) : whole;
  const tag = tagged ? whole.slice(colon + 1) : digest === undefined ? "latest" : undefined;
  const first = name.split("/")[0]!;
  const own = name.includes("/") && (/[.:]/.test(first) || first === "localhost");
  const registry = own ? first.replace(/^index\.docker\.io$/, "docker.io") : "docker.io";
  let repository = own ? name.slice(first.length + 1) : name;
  if (registry === "docker.io" && !repository.includes("/")) repository = `library/${repository}`;
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/i.test(registry) || !/^[a-z0-9]+((\.|_|__|-+|\/)[a-z0-9]+)*$/.test(repository) || (tag !== undefined && !/^\w[\w.-]{0,127}$/.test(tag)))
    throw new BadReference(reference);
  return { registry, repository, ...(tag !== undefined ? { tag } : {}), ...(digest !== undefined ? { digest } : {}) };
}
export class BadReference extends Error {
  constructor(reference: string) { super(`invalid reference format: ${reference}`); }
}

/** The name docker shows: without docker.io and library. */
export function familiar({ registry, repository }: Reference): string {
  return registry === "docker.io" ? repository.replace(/^library\//, "") : `${registry}/${repository}`;
}

const KINDS = [
  "application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

export class NotThere extends Error {}

export async function ask(reference: string, login?: Login): Promise<Told> {
  const at = parse(reference);
  const base = `https://${at.registry === "docker.io" ? "registry-1.docker.io" : at.registry}/v2/${at.repository}`;
  let authorization = "";
  const get = async (path: string): Promise<Response> => {
    const headers = { accept: KINDS, ...(authorization ? { authorization } : {}) };
    let answer = await fetch(base + path, { headers, signal: AbortSignal.timeout(20_000) });
    const asks = answer.headers.get("www-authenticate");
    if (answer.status === 401 && authorization === "" && asks !== null) {
      const basic = login && `Basic ${Buffer.from(`${login.username}:${login.password}`).toString("base64")}`;
      const says = Object.fromEntries([...asks.matchAll(/(\w+)="([^"]*)"/g)].map(([, key, value]) => [key, value]));
      if (/^bearer/i.test(asks) && says["realm"]?.startsWith("https://")) {
        const url = new URL(says["realm"]);
        if (says["service"]) url.searchParams.set("service", says["service"]);
        url.searchParams.set("scope", `repository:${at.repository}:pull`);
        const token = await fetch(url, { headers: basic ? { authorization: basic } : {}, signal: AbortSignal.timeout(20_000) });
        if (token.ok) {
          const body = (await token.json()) as { token?: string; access_token?: string };
          authorization = `Bearer ${body.token ?? body.access_token}`;
        }
      } else if (basic) authorization = basic;
      if (authorization !== "") answer = await fetch(base + path, { headers: { accept: KINDS, authorization }, signal: AbortSignal.timeout(20_000) });
    }
    if ([401, 403, 404].includes(answer.status))
      throw new NotThere(`pull access denied for ${familiar(at)}, repository does not exist or may require 'docker login'`);
    if (!answer.ok) throw new Error(`${at.registry} answered ${answer.status} for ${familiar(at)}`);
    return answer;
  };
  const digestOf = (body: string) => `sha256:${createHash("sha256").update(body).digest("hex")}`;
  type Manifest = {
    manifests?: { digest: string; platform?: { architecture: string; os: string } }[];
    config?: { digest: string };
    layers?: { size: number }[];
  };
  let body = await (await get(`/manifests/${at.digest ?? at.tag}`)).text();
  const digest = digestOf(body);
  if (at.digest !== undefined && at.digest !== digest) throw new Error(`${at.registry} did not give what ${at.digest} names`);
  let manifest = JSON.parse(body) as Manifest;
  let own = digest;
  if (manifest.manifests !== undefined) {
    const found = manifest.manifests.find((each) => each.platform?.os === "linux" && each.platform.architecture === "amd64");
    if (found === undefined) throw new NotThere(`no matching manifest for linux/amd64 in the manifest list entries of ${reference}`);
    body = await (await get(`/manifests/${found.digest}`)).text();
    own = found.digest;
    if (digestOf(body) !== own) throw new Error(`${at.registry} did not give what ${own} names`);
    manifest = JSON.parse(body) as Manifest;
  }
  if (manifest.config === undefined) throw new Error(`${reference} is not an image`);
  const blob = JSON.parse(await (await get(`/blobs/${manifest.config.digest}`)).text()) as { config?: ImageConfig; created?: string };
  return {
    id: manifest.config.digest, digest, pull: `${at.registry}/${at.repository}@${own}`,
    config: blob.config ?? {}, created: blob.created ?? new Date(0).toISOString(),
    size: (manifest.layers ?? []).reduce((all, layer) => all + layer.size, 0),
  };
}
