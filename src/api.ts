// Docker's Engine API over HTTP: https://docs.docker.com/reference/api/engine/
import { randomBytes } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import { posix } from "node:path";
import type { Duplex } from "node:stream";
import { finished } from "node:stream/promises";
import { gunzipSync } from "node:zlib";
import type { Process } from "virtax";
import { sdkVersion as VERSION, VirtaxError } from "virtax";
import type { CreateBody, Engine } from "./engine.ts";
import { drained, framed, lastLines, type Said, type Stream } from "./hub.ts";
import { BadReference, familiar, type ImageConfig, type Login, NotThere, parse } from "./registry.ts";
import { type Filters, filtersOf, imageInspected, imageListed, inspected, labelled, listed, named, networkShown, pathStat, volumeShown } from "./show.ts";
import { readAll, readTar } from "./tar.ts";
import { type Container, Refusal } from "./types.ts";

export const API = "1.51";
const OLDEST = "1.24";
const MOST_ARCHIVE = 1024 ** 3;

interface Exec {
  id: string;
  container: string;
  config: { Cmd: string[]; Env?: string[]; User?: string; WorkingDir?: string; Tty?: boolean; AttachStdin?: boolean; AttachStdout?: boolean; AttachStderr?: boolean };
  process?: Process;
  running: boolean;
  code: number | null;
}

interface Call { req: IncomingMessage; res: ServerResponse; query: URLSearchParams; at: string[]; json: <T>() => Promise<T>; gone: AbortSignal; hijack: () => Duplex }
type Does = (call: Call) => Promise<unknown>;

const yes = (value: string | null) => value !== null && !["", "0", "false", "no", "none"].includes(value.toLowerCase());
const seconds = (value: string | null) => (value === null || value === "" ? undefined : /^\d+(\.\d+)?$/.test(value) ? Number(value) : Date.parse(value) / 1000);

export function statusFor(error: unknown): number {
  if (error instanceof Refusal) return error.status;
  if (error instanceof BadReference || error instanceof SyntaxError) return 400;
  if (error instanceof NotThere) return 404;
  if (error instanceof VirtaxError) return { invalid: 400, missing: 404, conflict: 409, exhausted: 507, forbidden: 403, unavailable: 503 }[error.failure.class];
  return 500;
}

export function serve(engine: Engine): http.Server {
  const execs = new Map<string, Exec>();

  const login = (req: IncomingMessage): Login | undefined => {
    const header = req.headers["x-registry-auth"];
    if (typeof header !== "string" || header === "") return undefined;
    try {
      const { username, password } = JSON.parse(Buffer.from(header, "base64url").toString()) as Partial<Login>;
      return username && password ? { username, password } : undefined;
    } catch { return undefined; }
  };

  const matching = async (filters: Filters, all: boolean): Promise<Container[]> => {
    const containers = await engine.containers();
    const images = filters["ancestor"] ? await engine.images() : [];
    const nets = filters["network"] ? await engine.networks() : [];
    const beforeOf = async (key: string) => (filters[key]?.[0] ? Date.parse((await engine.container(filters[key]![0]!)).made.created) : undefined);
    const [before, since] = [await beforeOf("before"), await beforeOf("since")];
    return containers.filter((each) => {
      const born = Date.parse(each.made.created);
      return (
        (all || filters["status"] !== undefined || filters["exited"] !== undefined || each.state === "running" || each.state === "paused") &&
        (!filters["status"]?.length || filters["status"].includes(each.state)) &&
        (!filters["exited"]?.length || (each.state === "exited" && filters["exited"].includes(String(each.live.code ?? 0)))) &&
        (!filters["id"]?.length || filters["id"].some((id) => each.id.startsWith(id))) &&
        named(each.name, filters["name"]) && labelled(each.made.config.Labels, filters["label"]) &&
        (!filters["volume"]?.length || each.made.volumes.some((volume) => filters["volume"]!.some((asked) => asked === volume.name || asked === volume.at))) &&
        (!filters["network"]?.length || each.live.nets.some((joined) => filters["network"]!.some((asked) => asked === joined.name || joined.network.startsWith(asked)) && nets.length > 0)) &&
        (!filters["health"]?.length || filters["health"].includes(engine.health(each.id)?.Status ?? "none")) &&
        (!filters["ancestor"]?.length || images.some((image) => image.id === each.made.image && filters["ancestor"]!.some((asked) => image.refs.includes(asked.includes(":") ? asked : `${asked}:latest`) || image.id.slice(7).startsWith(asked.replace(/^sha256:/, ""))))) &&
        (before === undefined || born < before) && (since === undefined || born > since)
      );
    });
  };

  /** Sends what a process writes to a client, in frames unless it is a terminal's, and never faster than it reads. */
  const sender = (to: Duplex | ServerResponse, tty: boolean, wants: Record<Stream, boolean>) => ({ stream, bytes }: Pick<Said, "stream" | "bytes">) => {
    if (wants[stream] && !to.writableEnded && !to.destroyed) to.write(tty ? bytes : framed(stream, bytes));
  };

  const attach: Does = async ({ at, query, hijack, gone }) => {
    const container = await engine.container(at[0]!);
    if (container.state === "exited" && !yes(query.get("stream"))) throw new Refusal(409, "the container is not running");
    const tty = container.made.config.Tty === true;
    const to = hijack();
    const send = sender(to, tty, { 1: yes(query.get("stdout")), 2: yes(query.get("stderr")) });
    const waited = container.state === "created" || container.state === "exited";
    const hub = await engine.started(container, gone);
    if (hub === undefined) { to.end(); return; }
    if (yes(query.get("stdin")) && container.made.config.OpenStdin) void type(to, engine.process(container.id), container.made.config.StdinOnce === true);
    await hub.read(send, { past: waited || yes(query.get("logs")) ? [...hub.said] : [], follow: yes(query.get("stream")), signal: gone });
    to.end();
  };

  const type = async (from: Duplex, process: Process | undefined, once: boolean) => {
    if (process === undefined) return;
    try {
      for await (const bytes of from.iterator({ destroyOnReturn: false })) await process.write(bytes as Buffer);
      if (once) await process.end();
    } catch { /* the client or the process is gone */ }
  };

  const logs: Does = async ({ at, query, res, gone }) => {
    const container = await engine.container(at[0]!);
    if (!yes(query.get("stdout")) && !yes(query.get("stderr"))) throw new Refusal(400, "Bad parameters: you must choose at least one stream");
    const tty = container.made.config.Tty === true;
    const [since, until] = [seconds(query.get("since")) || undefined, seconds(query.get("until")) || undefined];
    const send = sender(res, tty, { 1: yes(query.get("stdout")), 2: yes(query.get("stderr")) });
    let past = engine.written(container).filter((said) => (since === undefined || said.at.getTime() >= since * 1000) && (until === undefined || said.at.getTime() <= until * 1000));
    const tail = query.get("tail");
    if (tail !== null && /^\d+$/.test(tail)) past = lastLines(past, Number(tail));
    res.writeHead(200, { "content-type": tty ? "application/vnd.docker.raw-stream" : "application/vnd.docker.multiplexed-stream" });
    res.flushHeaders();
    const stamped = yes(query.get("timestamps")) ? (said: Said) => send({ ...said, bytes: Buffer.concat([Buffer.from(`${said.at.toISOString()} `), said.bytes]) }) : send;
    const follow = yes(query.get("follow")) && (container.state === "running" || container.state === "paused");
    await engine.output(container).read(stamped, { past, follow, signal: gone });
    res.end();
  };

  const startExec: Does = async ({ at, json, hijack, res, gone }) => {
    const exec = execs.get(at[0]!);
    if (exec === undefined) throw new Refusal(404, `No such exec instance: ${at[0]}`);
    if (exec.running || exec.code !== null) throw new Refusal(409, `exec ${exec.id} has already run`);
    const { Detach = false, Tty, ConsoleSize } = await json<{ Detach?: boolean; Tty?: boolean; ConsoleSize?: [number, number] | null }>();
    const { config } = exec;
    const container = await engine.container(exec.container);
    const image = (await engine.images()).find((each) => each.id === container.made.image)?.made.config;
    const inside = engine.inside(container, image);
    const tty = config.Tty ?? Tty ?? false;
    const [rows, columns] = ConsoleSize ?? [24, 80];
    exec.running = true;
    let process: Process;
    try {
      process = exec.process = await engine.cluster.machine.spawn(container.machine!, config.Cmd, {
        user: config.User || inside.user, cwd: config.WorkingDir || inside.cwd, keep: Detach,
        ...(config.Env?.length ? { env: Object.fromEntries(config.Env.map((pair) => [pair.split("=", 1)[0]!, pair.slice(pair.indexOf("=") + 1)])) } : {}),
        ...(tty ? { terminal: { rows: rows || 24, columns: columns || 80 } } : {}),
      });
    } catch (error) {
      exec.running = false;
      exec.code = 126;
      throw error;
    }
    engine.emit("container", `exec_start: ${config.Cmd.join(" ")}`, container.id, { name: container.name, execID: exec.id });
    void process.exit.then(
      (how) => { exec.running = false; exec.code = "code" in how ? how.code : 137; engine.emit("container", "exec_die", container.id, { name: container.name, execID: exec.id, exitCode: String(exec.code) }); },
      () => { exec.running = false; exec.code ??= 137; },
    );
    const drain = async (from: AsyncIterable<Uint8Array>, each: (bytes: Uint8Array) => void) => { for await (const bytes of from) each(bytes); };
    if (Detach) {
      if (!config.AttachStdin) await process.end().catch(() => undefined);
      void drain(process.output, () => undefined).catch(() => undefined);
      void drain(process.errors, () => undefined).catch(() => undefined);
      res.writeHead(200).end();
      return;
    }
    const to = hijack();
    if (config.AttachStdin) void type(to, process, true);
    else await process.end().catch(() => undefined);
    gone.addEventListener("abort", () => void process.close().catch(() => undefined));
    const send = async (stream: Stream, from: AsyncIterable<Uint8Array>) => {
      for await (const bytes of from) if (!to.write(tty ? bytes : framed(stream, bytes))) await drained(to);
    };
    await Promise.all([send(1, process.output), send(2, process.errors)]).catch(() => undefined);
    await process.exit.catch(() => undefined);
    to.end();
  };

  const progress = async (res: ServerResponse, does: (say: (line: object) => void) => Promise<unknown>) => {
    let begun = false;
    const begin = () => { if (!begun) { begun = true; res.writeHead(200, { "content-type": "application/json" }); } };
    try {
      await does((line) => { begin(); res.write(`${JSON.stringify(line)}\n`); });
    } catch (error) {
      const message = (error as Error).message;
      if (!begun) throw error;
      res.write(`${JSON.stringify({ errorDetail: { message }, error: message })}\n`);
    }
    begin();
    res.end();
  };

  const info = async () => {
    const [containers, images, nodes] = await Promise.all([engine.containers(), engine.images(), engine.cluster.node.list()]);
    const count = (state: Container["state"]) => containers.filter((each) => each.state === state).length;
    return {
      ID: "vxdock", Containers: containers.length, ContainersRunning: count("running"), ContainersPaused: count("paused"), ContainersStopped: count("exited") + count("created"), Images: images.length,
      Driver: "virtax", DriverStatus: [["Nodes", nodes.map((node) => node.name).join(", ")], ["virtax SDK", VERSION]], Plugins: { Volume: ["local"], Network: ["bridge"], Authorization: null, Log: ["json-file"] },
      MemoryLimit: true, SwapLimit: false, CpuCfsPeriod: false, CpuCfsQuota: false, CPUShares: false, CPUSet: false, PidsLimit: false, IPv4Forwarding: true, OomKillDisable: false, NGoroutines: 0, NFd: 0, NEventsListener: 0,
      SystemTime: new Date().toISOString(), LoggingDriver: "json-file", CgroupDriver: "none", KernelVersion: "each container has its own", OperatingSystem: "virtax", OSType: "linux", OSVersion: "", Architecture: "x86_64",
      NCPU: os.cpus().length, MemTotal: os.totalmem(), IndexServerAddress: "https://index.docker.io/v1/", RegistryConfig: { IndexConfigs: {}, InsecureRegistryCIDRs: [], Mirrors: [] }, GenericResources: null, DockerRootDir: "",
      HttpProxy: "", HttpsProxy: "", NoProxy: "", Name: os.hostname(), Labels: [], ExperimentalBuild: false, ServerVersion: "vxdock-0.1.0", Runtimes: { virtax: { path: "virtax" } }, DefaultRuntime: "virtax",
      Swarm: { NodeID: "", NodeAddr: "", LocalNodeState: "inactive", ControlAvailable: false, Error: "", RemoteManagers: null }, LiveRestoreEnabled: true, Isolation: "", InitBinary: "", SecurityOptions: ["name=microvm"], Warnings: null,
    };
  };

  const no = (what: string): Does => async () => { throw new Refusal(501, what); };
  const build = no("vxdock does not build images: build with docker or buildx, push, and pull here");

  const routes: [string, RegExp, Does][] = [
    ["GET", /^\/_ping$/, async ({ res }) => void res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-cache" }).end("OK")],
    ["HEAD", /^\/_ping$/, async ({ res }) => void res.writeHead(200, { "cache-control": "no-cache" }).end()],
    ["GET", /^\/version$/, async () => ({
      Platform: { Name: "vxdock on virtax" }, Version: "0.1.0", ApiVersion: API, MinAPIVersion: OLDEST, Os: "linux", Arch: "amd64", KernelVersion: "", GoVersion: "", GitCommit: "", BuildTime: "",
      Components: [{ Name: "vxdock", Version: "0.1.0", Details: { ApiVersion: API, MinAPIVersion: OLDEST } }, { Name: "virtax SDK", Version: VERSION, Details: {} }],
    })],
    ["GET", /^\/info$/, info],
    ["POST", /^\/auth$/, async () => ({ Status: "Login Succeeded", IdentityToken: "" })],
    ["GET", /^\/events$/, async ({ query, res, gone }) => {
      const filters = filtersOf(query.get("filters"));
      res.writeHead(200, { "content-type": "application/json" });
      res.flushHeaders();
      const until = seconds(query.get("until"));
      const off = engine.onEvent((event) => {
        const { ID, Attributes } = event.Actor;
        const about = (key: string, type: string) => !filters[key]?.length || (event.Type === type && filters[key]!.some((asked) => asked === Attributes["name"] || ID.startsWith(asked)));
        if ((!filters["type"]?.length || filters["type"].includes(event.Type)) && (!filters["event"]?.length || filters["event"].some((asked) => event.Action === asked || event.Action.startsWith(`${asked}:`)))
          && about("container", "container") && about("network", "network") && about("volume", "volume") && about("image", "image") && labelled(Attributes, filters["label"]))
          res.write(`${JSON.stringify({ status: event.Action, id: ID, from: Attributes["image"], scope: "local", ...event })}\n`);
      }, seconds(query.get("since")));
      if (until === undefined || until * 1000 > Date.now())
        await new Promise<void>((done) => {
          const timer = until === undefined ? undefined : setTimeout(done, Math.min(until * 1000 - Date.now(), 2 ** 31 - 1));
          gone.addEventListener("abort", () => { clearTimeout(timer); done(); });
          if (gone.aborted) done();
        });
      off();
      res.end();
    }],
    ["GET", /^\/system\/df$/, async () => {
      const [containers, images, volumes] = await Promise.all([engine.containers(), engine.images(), engine.volumes()]);
      return { LayersSize: 0, Images: images.map((image) => imageListed(image, containers.filter((each) => each.made.image === image.id).length)), Containers: await listed(engine, containers), Volumes: volumes.map((volume) => ({ ...volumeShown(volume), UsageData: { Size: -1, RefCount: containers.filter((each) => each.made.volumes.some((has) => has.name === volume.name)).length } })), BuildCache: [] };
    }],

    ["GET", /^\/containers\/json$/, async ({ query }) => {
      const found = await matching(filtersOf(query.get("filters")), yes(query.get("all")));
      const limit = Number(query.get("limit") ?? 0);
      return listed(engine, limit > 0 ? found.slice(0, limit) : found);
    }],
    ["POST", /^\/containers\/create$/, async ({ query, json, res }) => {
      const { id, warnings } = await engine.create(await json<CreateBody>(), query.get("name") ?? undefined);
      send(res, 201, { Id: id, Warnings: warnings });
    }],
    ["POST", /^\/containers\/prune$/, async ({ query }) => {
      const filters = filtersOf(query.get("filters"));
      const gone: string[] = [];
      for (const each of await engine.containers())
        if ((each.state === "exited" || each.state === "created") && labelled(each.made.config.Labels, filters["label"])) { await engine.remove(each.id, { force: false, volumes: false }); gone.push(each.id); }
      return { ContainersDeleted: gone, SpaceReclaimed: 0 };
    }],
    ["GET", /^\/containers\/([^/]+)\/json$/, async ({ at }) => inspected(engine, await engine.container(at[0]!))],
    ["GET", /^\/containers\/([^/]+)\/logs$/, logs],
    ["POST", /^\/containers\/([^/]+)\/attach$/, attach],
    ["POST", /^\/containers\/([^/]+)\/start$/, async ({ at, res }) => {
      const container = await engine.container(at[0]!);
      const [rows, columns] = (container.made.host["ConsoleSize"] as [number, number] | undefined) ?? [0, 0];
      res.writeHead((await engine.start(container.id, rows && columns ? { rows, columns } : undefined)) ? 204 : 304).end();
    }],
    ["POST", /^\/containers\/([^/]+)\/stop$/, async ({ at, query, res }) => {
      const t = seconds(query.get("t"));
      res.writeHead((await engine.stop(at[0]!, { ...(query.get("signal") ? { signal: query.get("signal")! } : {}), ...(t !== undefined ? { grace: t } : {}) })) ? 204 : 304).end();
    }],
    ["POST", /^\/containers\/([^/]+)\/restart$/, async ({ at, query, res }) => {
      const t = seconds(query.get("t"));
      await engine.stop(at[0]!, t !== undefined ? { grace: t } : {});
      await engine.start(at[0]!);
      res.writeHead(204).end();
    }],
    ["POST", /^\/containers\/([^/]+)\/kill$/, async ({ at, query, res }) => { await engine.kill(at[0]!, query.get("signal") || "KILL"); res.writeHead(204).end(); }],
    ["POST", /^\/containers\/([^/]+)\/pause$/, async ({ at, res }) => { await engine.pause(at[0]!, true); res.writeHead(204).end(); }],
    ["POST", /^\/containers\/([^/]+)\/unpause$/, async ({ at, res }) => { await engine.pause(at[0]!, false); res.writeHead(204).end(); }],
    ["POST", /^\/containers\/([^/]+)\/rename$/, async ({ at, query, res }) => { await engine.rename(at[0]!, query.get("name") ?? ""); res.writeHead(204).end(); }],
    ["POST", /^\/containers\/([^/]+)\/resize$/, async ({ at, query, res }) => {
      const { id } = await engine.container(at[0]!);
      await engine.process(id)?.resize({ rows: Number(query.get("h")), columns: Number(query.get("w")) }).catch(() => undefined);
      res.writeHead(200).end();
    }],
    ["POST", /^\/containers\/([^/]+)\/wait$/, async ({ at, query, res, gone }) => {
      const code = await engine.wait(at[0]!, query.get("condition") || "not-running", gone, () => { res.writeHead(200, { "content-type": "application/json" }); res.flushHeaders(); });
      res.end(JSON.stringify({ StatusCode: code }));
    }],
    ["GET", /^\/containers\/([^/]+)\/top$/, async ({ at, query }) => {
      const container = await engine.container(at[0]!);
      if (container.state !== "running") throw new Refusal(409, `container ${container.id} is not running`);
      const said = await engine.cluster.machine.exec(container.machine!, ["ps", ...(query.get("ps_args")?.split(/\s+/).filter(Boolean) ?? [])], { user: "0", cwd: "/" });
      if (said.code !== 0) throw new Refusal(500, `the image's ps: ${Buffer.from(said.errors).toString().trim()}`);
      const lines = Buffer.from(said.output).toString().trim().split("\n").map((line) => line.trim().split(/\s+/));
      const Titles = lines.shift() ?? [];
      return { Titles, Processes: lines.map((line) => [...line.slice(0, Titles.length - 1), line.slice(Titles.length - 1).join(" ")]) };
    }],
    ["GET", /^\/containers\/([^/]+)\/export$/, async ({ at, res }) => engine.withFiles(at[0]!, async (machine) => {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      for await (const part of engine.guest.pack(machine)) if (!res.write(part)) await drained(res);
      res.end();
    })],
    ["HEAD", /^\/containers\/([^/]+)\/archive$/, async ({ at, query, res }) => engine.withFiles(at[0]!, async (machine) => {
      const path = posix.resolve("/", query.get("path") ?? "");
      res.writeHead(200, { "x-docker-container-path-stat": pathStat(path, await engine.guest.stat(machine, path)) }).end();
    })],
    ["GET", /^\/containers\/([^/]+)\/archive$/, async ({ at, query, res }) => engine.withFiles(at[0]!, async (machine) => {
      const path = posix.resolve("/", query.get("path") ?? "");
      const found = await engine.guest.stat(machine, path);
      res.writeHead(200, { "content-type": "application/x-tar", "x-docker-container-path-stat": pathStat(path, found) });
      for await (const part of engine.guest.pack(machine, path)) if (!res.write(part)) await drained(res);
      res.end();
    })],
    ["PUT", /^\/containers\/([^/]+)\/archive$/, async ({ at, query, req, res }) => {
      let body = await readAll(req, MOST_ARCHIVE);
      if (body[0] === 0x1f && body[1] === 0x8b) body = gunzipSync(body, { maxOutputLength: MOST_ARCHIVE });
      let entries;
      try { entries = readTar(body); } catch (error) { throw new Refusal(400, (error as Error).message); }
      await engine.put(at[0]!, posix.resolve("/", query.get("path") ?? ""), entries);
      res.writeHead(200).end();
    }],
    ["DELETE", /^\/containers\/([^/]+)$/, async ({ at, query, res }) => { await engine.remove(at[0]!, { force: yes(query.get("force")), volumes: yes(query.get("v")) }); res.writeHead(204).end(); }],
    ["POST", /^\/commit$/, async ({ query, json, res }) => {
      const repo = query.get("repo");
      const at = repo ? parse(`${repo}${query.get("tag") ? `:${query.get("tag")}` : ""}`) : undefined;
      const config = await json<ImageConfig | null>();
      const id = await engine.commit(query.get("container") ?? "", {
        ...(at ? { ref: `${familiar(at)}:${at.tag}` } : {}), changes: query.getAll("changes"), ...(query.get("comment") ? { comment: query.get("comment")! } : {}), ...(config?.Cmd ? { config: { Cmd: config.Cmd } } : {}),
      });
      send(res, 201, { Id: id });
    }],

    ["POST", /^\/containers\/([^/]+)\/exec$/, async ({ at, json, res }) => {
      const container = await engine.container(at[0]!);
      if (container.state === "paused") throw new Refusal(409, `container ${container.id} is paused, unpause the container before exec`);
      if (container.state !== "running") throw new Refusal(409, `container ${container.id} is not running`);
      const config = await json<Exec["config"]>();
      if (!config.Cmd?.length) throw new Refusal(400, "No exec command specified");
      const id = randomBytes(32).toString("hex");
      execs.set(id, { id, container: container.id, config, running: false, code: null });
      if (execs.size > 4096) execs.delete(execs.keys().next().value!);
      send(res, 201, { Id: id });
    }],
    ["POST", /^\/exec\/([^/]+)\/start$/, startExec],
    ["POST", /^\/exec\/([^/]+)\/resize$/, async ({ at, query, res }) => {
      await execs.get(at[0]!)?.process?.resize({ rows: Number(query.get("h")), columns: Number(query.get("w")) }).catch(() => undefined);
      res.writeHead(200).end();
    }],
    ["GET", /^\/exec\/([^/]+)\/json$/, async ({ at }) => {
      const exec = execs.get(at[0]!);
      if (exec === undefined) throw new Refusal(404, `No such exec instance: ${at[0]}`);
      const { config } = exec;
      return {
        ID: exec.id, Running: exec.running, ExitCode: exec.code, ContainerID: exec.container, Pid: exec.running ? 1 : 0, CanRemove: false, DetachKeys: "", OpenStdin: config.AttachStdin ?? false, OpenStdout: config.AttachStdout ?? false, OpenStderr: config.AttachStderr ?? false,
        ProcessConfig: { entrypoint: config.Cmd[0], arguments: config.Cmd.slice(1), tty: config.Tty ?? false, privileged: false, user: config.User ?? "" },
      };
    }],

    ["GET", /^\/images\/json$/, async ({ query }) => {
      const filters = filtersOf(query.get("filters"));
      const containers = await engine.containers();
      const like = (ref: string, asked: string) => { const [name, tag] = asked.split(":"); const at = ref.lastIndexOf(":"); return new RegExp(`^${name!.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*")}$`).test(ref.slice(0, at)) && (tag === undefined || tag === "*" || tag === ref.slice(at + 1)); };
      return (await engine.images())
        .filter((image) => labelled(image.made.config.Labels, filters["label"]) && (!filters["reference"]?.length || image.refs.some((ref) => filters["reference"]!.some((asked) => like(ref, asked)))) && (!filters["dangling"]?.length || yes(filters["dangling"][0]!) === (image.refs.length === 0)))
        .sort((a, b) => b.made.created.localeCompare(a.made.created))
        .map((image) => imageListed(image, containers.filter((each) => each.made.image === image.id).length));
    }],
    ["POST", /^\/images\/create$/, async ({ query, req, res }) => {
      const from = query.get("fromImage");
      if (!from) throw new Refusal(501, "images are pulled from a registry, not imported");
      const tag = query.get("tag");
      const platform = query.get("platform");
      if (platform && !/^linux(\/(amd64|x86_64))?$/.test(platform)) throw new Refusal(400, `${platform} does not run here: only linux/amd64`);
      await progress(res, (say) => engine.pull(tag ? `${from}${tag.startsWith("sha256:") ? "@" : ":"}${tag}` : from, login(req), say));
    }],
    ["POST", /^\/images\/prune$/, async ({ query }) => {
      const filters = filtersOf(query.get("filters"));
      const all = filters["dangling"]?.length ? !yes(filters["dangling"][0]!) : false;
      const used = new Set((await engine.containers()).map((each) => each.made.image));
      const gone: object[] = [];
      for (const image of await engine.images()) if (!used.has(image.id) && (all || image.refs.length === 0) && labelled(image.made.config.Labels, filters["label"])) gone.push(...(await engine.removeImage(image.id, true)));
      return { ImagesDeleted: gone, SpaceReclaimed: 0 };
    }],
    ["GET", /^\/images\/(.+)\/json$/, async ({ at }) => imageInspected(await engine.image(at[0]!))],
    ["GET", /^\/images\/(.+)\/history$/, async ({ at }) => { const image = await engine.image(at[0]!); return [{ Id: image.id, Created: Math.floor(Date.parse(image.made.created) / 1000), CreatedBy: image.made.memory ? "a running container" : "", Tags: image.refs, Size: image.made.size, Comment: image.made.comment ?? "" }]; }],
    ["POST", /^\/images\/(.+)\/tag$/, async ({ at, query, res }) => {
      const to = parse(`${query.get("repo")}:${query.get("tag") || "latest"}`);
      await engine.tag(await engine.image(at[0]!), `${familiar(to)}:${to.tag}`);
      res.writeHead(201).end();
    }],
    ["POST", /^\/images\/(.+)\/push$/, no("vxdock does not push images")],
    ["DELETE", /^\/images\/(.+)$/, async ({ at, query }) => engine.removeImage(at[0]!, yes(query.get("force")))],
    ["POST", /^\/build$/, build],
    ["POST", /^\/build\/prune$/, async () => ({ CachesDeleted: null, SpaceReclaimed: 0 })],
    ["POST", /^\/(session|grpc)$/, build],

    ["GET", /^\/networks$/, async ({ query }) => {
      const filters = filtersOf(query.get("filters"));
      return (await engine.networks()).filter((net) => named(net.name, filters["name"]) && labelled(net.labels, filters["label"]) && (!filters["id"]?.length || filters["id"].some((id) => net.id.startsWith(id))) && (!filters["driver"]?.length || filters["driver"].includes("bridge"))).map((net) => networkShown(net));
    }],
    ["POST", /^\/networks\/create$/, async ({ json, res }) => {
      const body = await json<{ Name: string; Driver?: string; Internal?: boolean; Labels?: Record<string, string>; IPAM?: { Config?: { Subnet?: string }[] } }>();
      if (!body.Name) throw new Refusal(400, "a network needs a name");
      if (body.Driver && !["bridge", "default"].includes(body.Driver)) throw new Refusal(404, `could not find plugin ${body.Driver} in v1 plugin registry: plugin not found`);
      const range = body.IPAM?.Config?.[0]?.Subnet;
      send(res, 201, { Id: await engine.createNetwork(body.Name, { labels: body.Labels ?? {}, internal: body.Internal ?? false, ...(range ? { range } : {}) }), Warning: "" });
    }],
    ["POST", /^\/networks\/prune$/, async ({ query }) => {
      const filters = filtersOf(query.get("filters"));
      const used = new Set((await engine.containers()).flatMap((each) => each.live.nets.map((joined) => joined.network)));
      const gone: string[] = [];
      for (const net of await engine.networks()) if (net.name !== "bridge" && !used.has(net.id) && labelled(net.labels, filters["label"])) { await engine.removeNetwork(net.id); gone.push(net.name); }
      return { NetworksDeleted: gone };
    }],
    ["POST", /^\/networks\/([^/]+)\/connect$/, async ({ at, json, res }) => { const body = await json<{ Container: string; EndpointConfig?: object }>(); await engine.join(at[0]!, body.Container, body.EndpointConfig ?? {}); res.writeHead(200).end(); }],
    ["POST", /^\/networks\/([^/]+)\/disconnect$/, async ({ at, json, res }) => { await engine.leave(at[0]!, (await json<{ Container: string }>()).Container); res.writeHead(200).end(); }],
    ["GET", /^\/networks\/([^/]+)$/, async ({ at }) => networkShown(await engine.network(at[0]!), await engine.containers())],
    ["DELETE", /^\/networks\/([^/]+)$/, async ({ at, res }) => { await engine.removeNetwork(at[0]!); res.writeHead(204).end(); }],

    ["GET", /^\/volumes$/, async ({ query }) => {
      const filters = filtersOf(query.get("filters"));
      return { Volumes: (await engine.volumes()).filter((volume) => named(volume.name, filters["name"]) && labelled(volume.labels, filters["label"])).map(volumeShown), Warnings: null };
    }],
    ["POST", /^\/volumes\/create$/, async ({ json, res }) => {
      const body = await json<{ Name?: string; Labels?: Record<string, string>; Driver?: string; DriverOpts?: Record<string, string> }>();
      if (body.Driver && body.Driver !== "local") throw new Refusal(404, `error looking up volume plugin ${body.Driver}: plugin "${body.Driver}" not found`);
      const [, n, unit = ""] = /^(\d+)([mgt]?)i?b?$/i.exec(body.DriverOpts?.["size"] ?? "") ?? [];
      const size = n === undefined ? undefined : Number(n) * 1024 ** ({ "": 0, m: 2, g: 3, t: 4 }[unit.toLowerCase()] ?? 0);
      const name = body.Name || randomBytes(32).toString("hex");
      send(res, 201, volumeShown(await engine.newVolume(name, body.Labels ?? {}, !body.Name, undefined, size)));
    }],
    ["POST", /^\/volumes\/prune$/, async ({ query }) => {
      const filters = filtersOf(query.get("filters"));
      const used = new Set((await engine.containers()).flatMap((each) => each.made.volumes.map((volume) => volume.name)));
      const gone: string[] = [];
      for (const volume of await engine.volumes()) if (!used.has(volume.name) && (volume.anonymous || yes(filters["all"]?.[0] ?? null)) && labelled(volume.labels, filters["label"])) { await engine.removeVolume(volume.name); gone.push(volume.name); }
      return { VolumesDeleted: gone, SpaceReclaimed: 0 };
    }],
    ["GET", /^\/volumes\/([^/]+)$/, async ({ at }) => volumeShown(await engine.volume(at[0]!))],
    ["DELETE", /^\/volumes\/([^/]+)$/, async ({ at, query, res }) => { await engine.removeVolume(at[0]!, yes(query.get("force"))); res.writeHead(204).end(); }],
    ["GET", /^\/(swarm|services|nodes|tasks|secrets|configs|plugins)(\/.*)?$/, no("This node is not a swarm manager, and vxdock has no swarm")],
  ];

  const send = (res: ServerResponse, status: number, body: unknown) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) }).end(text);
  };

  const answer = async (req: IncomingMessage, res: ServerResponse, hijack: () => Duplex, body: () => Promise<Buffer>, gone: AbortSignal) => {
    res.setHeader("Api-Version", API).setHeader("Ostype", "linux").setHeader("Docker-Experimental", "false").setHeader("Server", "vxdock/0.1.0 (linux)");
    try {
      const url = new URL(req.url ?? "/", "http://vxdock");
      const path = url.pathname.replace(/^\/v\d+\.\d+(?=\/)/, "");
      for (const [method, pattern, does] of routes) {
        const found = method === req.method ? pattern.exec(path) : null;
        if (found === null) continue;
        const json = async <T>() => { const text = (await body()).toString(); return (text === "" ? {} : JSON.parse(text)) as T; };
        const result = await does({ req, res, query: url.searchParams, at: found.slice(1).map((each) => decodeURIComponent(each ?? "")), json, gone, hijack });
        if (result !== undefined && !res.headersSent) send(res, 200, result);
        return;
      }
      throw new Refusal(404, `page not found: ${req.method} ${path}`);
    } catch (error) {
      const status = statusFor(error);
      if (status >= 500 && status !== 501) engine.log(`${req.method} ${req.url}: ${(error as Error).stack}`);
      if (res.headersSent) res.destroy();
      else send(res, status, { message: (error as Error).message });
    }
  };

  const server = http.createServer((req, res) => {
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    const hijack = () => {
      // A client that does not ask to upgrade gets the bare stream all the same, as docker does it.
      const socket = req.socket;
      socket.write("HTTP/1.1 200 OK\r\nContent-Type: application/vnd.docker.raw-stream\r\n\r\n");
      socket.on("close", () => gone.abort());
      return socket;
    };
    void answer(req, res, hijack, () => readAll(req, 32 * 1024 * 1024), gone.signal);
  });
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const gone = new AbortController();
    socket.on("error", () => socket.destroy());
    socket.on("close", () => gone.abort());
    const length = Number(req.headers["content-length"] ?? 0);
    const body = async () => {
      let got = head;
      while (got.length < length) {
        const part = socket.read() as Buffer | null;
        if (part === null) await new Promise((done) => { socket.once("readable", done); socket.once("close", done); });
        else got = Buffer.concat([got, part]);
        if (socket.destroyed) break;
      }
      if (got.length > length) socket.unshift(got.subarray(length));
      return got.subarray(0, length);
    };
    const res = new http.ServerResponse(req);
    res.assignSocket(socket as never);
    res.shouldKeepAlive = false;
    void finished(res).then(() => { if (!hijacked) socket.end(); }, () => undefined);
    let hijacked = false;
    const hijack = () => {
      hijacked = true;
      res.detachSocket(socket as never);
      if (length === 0 && head.length > 0) socket.unshift(head);
      socket.write("HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
      return socket;
    };
    void answer(req, res, hijack, body, gone.signal);
  });
  server.keepAliveTimeout = 60_000;
  server.requestTimeout = 0;
  return server;
}
