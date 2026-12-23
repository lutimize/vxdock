// Containers, images, networks and volumes, said in virtax's machines, disks,
// points and networks. Nothing is remembered here that could not be read again
// from the cluster: `running` holds only what this process does for a container
// while it runs (its output, its ports, its health checks).
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import net from "node:net";
import { isAbsolute, join, posix } from "node:path";
import type { Client, Device, Disk, DiskId, Machine, MachineId, Network, OciMachine, OciResume, Point, PointId, Process } from "virtax";
import { failed, GiB, MiB } from "virtax";
import { ENDED, endingIn, Guest, INIT, MAIN, ROOT, vxinit } from "./guest.ts";
import { drained, Hub, type Said, type Stream } from "./hub.ts";
import { ID, KIND, NAME, pack, TooLarge, unpack, within } from "./labels.ts";
import { ask, familiar, type ImageConfig, type Login, parse, type Reference } from "./registry.ts";
import type { Entry } from "./tar.ts";
import { type Container, type ContainerConfig, type Endpoint, type HostConfig, type Image, type ImageMade, type Joined, type Live, type Made, type Mode, Refusal } from "./types.ts";

export const SIGNALS: Record<string, number> = {
  HUP: 1, INT: 2, QUIT: 3, ILL: 4, TRAP: 5, ABRT: 6, BUS: 7, FPE: 8, KILL: 9, USR1: 10, SEGV: 11, USR2: 12, PIPE: 13,
  ALRM: 14, TERM: 15, STKFLT: 16, CHLD: 17, CONT: 18, STOP: 19, TSTP: 20, TTIN: 21, TTOU: 22, URG: 23, XCPU: 24, XFSZ: 25,
  VTALRM: 26, PROF: 27, WINCH: 28, IO: 29, PWR: 30, SYS: 31,
};
export function signalNumber(of: string): number {
  const n = /^\d+$/.test(of) ? Number(of) : SIGNALS[of.toUpperCase().replace(/^SIG/, "")];
  if (n === undefined || n < 1 || n > 64) throw new Refusal(400, `Invalid signal: ${of}`);
  return n;
}

export const DEFAULT_MEMORY = MiB(512);
const VOLUME_SIZE = GiB(10);
const BRIDGE = "bridge";

export interface EngineEvent { Type: string; Action: string; Actor: { ID: string; Attributes: Record<string, string> }; time: number; timeNano: number }
export interface Volume { name: string; disk: DiskId; labels: Record<string, string>; created: string; anonymous: boolean }
export interface Net { id: string; name: string; network: Network; labels: Record<string, string>; created: string; internal: boolean }

interface HealthState { Status: string; FailingStreak: number; Log: { Start: string; End: string; ExitCode: number; Output: string }[] }

/** What this daemon does for a container that runs. */
interface Running {
  machine: MachineId;
  hub: Hub;
  /** What it wrote in its earlier runs. */
  earlier: Said[];
  process?: Process;
  listeners: net.Server[];
  sockets: Set<net.Socket>;
  stop: AbortController;
  stopping: boolean;
  restarts: number;
  ending?: Promise<void>;
  health?: HealthState;
}

export interface CreateBody extends ContainerConfig { HostConfig?: HostConfig; NetworkingConfig?: { EndpointsConfig?: Record<string, Endpoint | null> } }

const hex = () => randomBytes(32).toString("hex");
const now = () => new Date().toISOString();

/** The words the container runs: docker's rules for an entrypoint and a command over the image's. */
export function words(asked: ImageConfig, image: ImageConfig): string[] {
  const entrypoint = asked.Entrypoint?.length ? (asked.Entrypoint[0] === "" ? [] : asked.Entrypoint) : (image.Entrypoint ?? []);
  const command = asked.Cmd?.length ? asked.Cmd : asked.Entrypoint?.length ? [] : (image.Cmd ?? []);
  return [...entrypoint, ...command];
}

/** Compose attaches to services too, but those are services: they must outlive whoever watches them. */
export function modeOf(config: ContainerConfig, host: HostConfig): Mode {
  if (config.Tty || config.OpenStdin) return "session";
  const restarts = !["", "no", undefined].includes(host.RestartPolicy?.Name);
  const composed = config.Labels?.["com.docker.compose.project"] !== undefined;
  return config.AttachStdout === true && !restarts && !composed ? "session" : "service";
}

export function envOf(image: string[] | null | undefined, asked: string[] | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of [...(image ?? []), ...(asked ?? [])]) {
    const at = pair.indexOf("=");
    if (at > 0) out[pair.slice(0, at)] = pair.slice(at + 1);
    else delete out[pair];
  }
  return out;
}

/** A name virtax's DNS can say; docker allows more in a container's name, underscores first of all. */
export const dnsName = (name: string) => /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(name);

export function parseBind(bind: string): { from: string; at: string; readonly: boolean } {
  const [, from = "", at = "", options = ""] = /^((?:[A-Za-z]:[\\/])?[^:]*):([^:]+)(?::([^:]*))?$/.exec(bind) ?? [];
  if (from === "" || at === "") throw new Refusal(400, `invalid volume specification: '${bind}'`);
  if (!at.startsWith("/")) throw new Refusal(400, `invalid volume specification: '${bind}': invalid mount config for type "volume": invalid mount path: '${at}' mount path must be absolute`);
  return { from, at: posix.normalize(at), readonly: options.split(",").includes("ro") };
}

export class Engine {
  readonly guest: Guest;
  readonly cluster: Client;
  readonly publishOn: string;
  readonly log: (line: string) => void;
  private readonly running = new Map<string, Running>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly bus = new EventEmitter().setMaxListeners(0);
  private readonly past: EngineEvent[] = [];
  private readonly closing = new AbortController();
  private tools: Promise<{ store: `sto_${string}`; name: string }> | undefined;

  constructor(cluster: Client, { publishOn = "127.0.0.1", log = () => undefined }: { publishOn?: string; log?: (line: string) => void } = {}) {
    this.cluster = cluster;
    this.guest = new Guest(cluster);
    this.publishOn = publishOn;
    this.log = log;
  }

  // ---------------------------------------------------------------- the daemon

  /** Takes up what runs already: a container does not notice that its daemon was gone. */
  async open(): Promise<void> {
    void this.watch();
    await this.sweep().catch((error) => this.log(`what an earlier daemon left: ${error.message}`));
    for (const container of await this.containers()) {
      if (container.state === "running" || container.state === "paused") await this.takeUp(container).catch((error) => this.log(`${container.name}: ${error.message}`));
      else if (container.live.started !== undefined && container.live.finished === undefined) await this.ended(container.id).catch((error) => this.log(`${container.name}: ${error.message}`));
    }
  }

  /** Machines made to read the files of an ended container, whose daemon was killed over it. */
  private async sweep(): Promise<void> {
    const labels = { [KIND]: "files" };
    for (const machine of await this.cluster.machine.list({ labels })) {
      await this.cluster.machine.stop(machine.id, { force: true, wait: true }).catch(() => undefined);
      await this.cluster.machine.remove(machine.id);
    }
    for (const disk of await this.cluster.disk.list({ labels })) await this.cluster.disk.remove(disk.id);
  }

  async close(): Promise<void> {
    this.closing.abort();
    for (const running of this.running.values()) this.letGo(running);
    this.running.clear();
    await this.cluster.close();
  }

  private async watch(): Promise<void> {
    while (!this.closing.signal.aborted) {
      try {
        for await (const event of this.cluster.events.watch({ signal: this.closing.signal })) {
          if (event.what !== "machine-phase" || event.to !== "stopped") continue;
          for (const [id, running] of this.running) if (running.machine === event.machine) void this.ended(id).catch((error) => this.log(`${id}: ${error.message}`));
        }
      } catch (error) {
        if (!this.closing.signal.aborted) this.log(`the cluster's events: ${(error as Error).message}`);
      }
      // What ended while nobody listened is found by looking.
      await new Promise((done) => setTimeout(done, 1000));
      if (this.closing.signal.aborted) return;
      const machines = await this.cluster.machine.list({ labels: { [KIND]: "machine" } }).catch(() => undefined);
      if (machines !== undefined)
        for (const [id, running] of this.running)
          if (machines.find((machine) => machine.id === running.machine)?.phase === "stopped") void this.ended(id).catch(() => undefined);
    }
  }

  emit(Type: string, Action: string, ID_: string, Attributes: Record<string, string> = {}): void {
    const at = Date.now();
    const event = { Type, Action, Actor: { ID: ID_, Attributes }, time: Math.floor(at / 1000), timeNano: at * 1e6 };
    this.past.push(event);
    if (this.past.length > 512) this.past.shift();
    this.bus.emit("event", event);
  }
  onEvent(each: (event: EngineEvent) => void, since?: number): () => void {
    if (since !== undefined) for (const event of this.past) if (event.timeNano >= since * 1e9) each(event);
    this.bus.on("event", each);
    return () => this.bus.off("event", each);
  }
  private about(container: Container, action: string, more: Record<string, string> = {}): void {
    this.emit("container", action, container.id, { ...container.made.config.Labels, image: container.made.config.Image, name: container.name, ...more });
  }

  /** One change to a container at a time. */
  private async alone<T>(id: string, does: () => Promise<T>): Promise<T> {
    const before = this.locks.get(id) ?? Promise.resolve();
    const mine = before.then(does, does);
    const settled = mine.catch(() => undefined);
    this.locks.set(id, settled);
    try {
      return await mine;
    } finally {
      if (this.locks.get(id) === settled) this.locks.delete(id);
    }
  }

  // -------------------------------------------------------------------- images

  async images(): Promise<Image[]> {
    const labels = { [KIND]: "image" };
    const [disks, points] = await Promise.all([this.cluster.disk.list({ labels }), this.cluster.point.list({ labels })]);
    const read = (thing: Disk | Point, from: Image["from"]): Image[] => {
      const made = unpack<ImageMade>(thing.labels, "vxdock.made");
      if (made === undefined || !thing.ready) return [];
      return [{ id: thing.labels![ID]!, refs: unpack<string[]>(thing.labels, "vxdock.refs") ?? [], from, made }];
    };
    return [...disks.flatMap((disk) => read(disk, { disk: disk.id })), ...points.flatMap((point) => read(point, { point: point.id }))];
  }

  async image(asked: string): Promise<Image> {
    const images = await this.images();
    const missing = () => new Refusal(404, `No such image: ${asked.includes(":") || asked.includes("@") ? asked : `${asked}:latest`}`);
    const plain = asked.replace(/^sha256:/, "");
    let at: Reference | undefined;
    try { at = parse(asked); } catch { at = undefined; }
    if (at !== undefined) {
      const name = familiar(at);
      const found = images.find((image) => (at.digest !== undefined ? image.made.digests.includes(`${name}@${at.digest}`) : image.refs.includes(`${name}:${at.tag}`)));
      if (found !== undefined) return found;
    }
    if (!/^[0-9a-f]{4,64}$/.test(plain)) throw missing();
    const found = images.filter((image) => image.id.startsWith(`sha256:${plain}`));
    if (found.length > 1) throw new Refusal(400, `ambiguous image reference: ${asked}`);
    if (found.length === 0) throw missing();
    return found[0]!;
  }

  private imageLabels(id: string, refs: string[], made: ImageMade): Record<string, string> {
    return within({ [KIND]: "image", [ID]: id, ...pack("vxdock.refs", refs), ...pack("vxdock.made", made) });
  }
  private async setRefs(image: Image, refs: string[]): Promise<void> {
    const described = { name: refs[0] ?? image.id.slice(7, 19), labels: this.imageLabels(image.id, refs, image.made) };
    if ("disk" in image.from) await this.cluster.disk.update(image.from.disk, described);
    else await this.cluster.point.update(image.from.point, described);
  }

  async tag(image: Image, ref: string): Promise<void> {
    for (const other of await this.images()) if (other.id !== image.id && other.refs.includes(ref)) await this.setRefs(other, other.refs.filter((each) => each !== ref));
    if (!image.refs.includes(ref)) await this.setRefs(image, [...image.refs, ref]);
    this.emit("image", "tag", image.id, { name: ref });
  }

  async pull(reference: string, login: Login | undefined, say: (line: object) => void): Promise<void> {
    const at = parse(reference);
    const name = familiar(at);
    const ref = at.digest !== undefined ? `${name}@${at.digest}` : `${name}:${at.tag}`;
    say({ status: `Pulling from ${at.registry === "docker.io" ? at.repository : name}`, id: at.tag ?? at.digest });
    const told = await ask(reference, login);
    await this.alone(told.id, async () => {
      let image = (await this.images()).find((each) => each.id === told.id);
      const had = image !== undefined;
      const digest = `${name}@${told.digest}`;
      if (image === undefined) {
        const short = told.id.slice(7, 19);
        say({ status: "Pulling fs layer", id: short });
        const made: ImageMade = { created: told.created, config: told.config, digests: [digest], size: told.size };
        const refs = at.tag !== undefined ? [`${name}:${at.tag}`] : [];
        const disk = await this.cluster.disk.fromImage(told.pull, { name: ref, labels: this.imageLabels(told.id, refs, made), ...(login ? { credentials: login } : {}) }, { wait: true });
        say({ status: "Pull complete", id: short });
        image = { id: told.id, refs, from: { disk: disk.id }, made };
      } else if (!image.made.digests.includes(digest)) {
        image.made.digests.push(digest);
        await this.setRefs(image, image.refs);
      }
      if (at.tag !== undefined) await this.tag(image, `${name}:${at.tag}`);
      this.emit("image", "pull", ref, { name });
      say({ status: `Digest: ${told.digest}` });
      say({ status: `Status: ${had ? "Image is up to date" : "Downloaded newer image"} for ${ref}` });
    });
  }

  async removeImage(asked: string, force: boolean): Promise<object[]> {
    const image = await this.image(asked);
    const byId = image.id.slice(7).startsWith(asked.replace(/^sha256:/, ""));
    const at = byId ? undefined : parse(asked);
    const ref = at === undefined ? undefined : `${familiar(at)}:${at.tag}`;
    if (byId && image.refs.length > 1 && !force) throw new Refusal(409, `conflict: unable to delete ${asked} (must be forced) - image is referenced in multiple repositories`);
    if (ref !== undefined && image.refs.length > 1) {
      await this.setRefs(image, image.refs.filter((each) => each !== ref));
      return [{ Untagged: ref }];
    }
    const user = (await this.containers()).find((container) => container.made.image === image.id);
    if (user !== undefined && !(force && user.state !== "running"))
      throw new Refusal(409, `conflict: unable to remove repository reference "${asked}" (${force ? "cannot be forced" : "must force"}) - container ${user.id.slice(0, 12)} is using its referenced image ${image.id.slice(7, 19)}`);
    if ("disk" in image.from) await this.cluster.disk.remove(image.from.disk);
    else await this.removePoint(image.from.point);
    this.emit("image", "delete", image.id);
    return [...image.refs.map((each) => ({ Untagged: each })), { Deleted: image.id }];
  }

  private async removePoint(id: PointId): Promise<void> {
    await this.cluster.point.remove(id);
  }

  /**
   * The image of a container. Of one that runs it is a point: its memory and its
   * processes go into the image, and a container of it goes on from there.
   */
  async commit(id: string, { ref, config, changes, comment, memory = true }: { ref?: string; config?: ImageConfig; changes: string[]; comment?: string; memory?: boolean }): Promise<string> {
    const container = await this.container(id);
    const parent = (await this.images()).find((image) => image.id === container.made.image);
    const base: ImageConfig = { ...parent?.made.config, ...imagePart(container.made.config, parent?.made.config), ...(config ?? {}) };
    const changed = change(base, changes);
    const warm = memory && changed.Labels?.["dev.vxdock.memory"] !== "false" && (container.state === "running" || container.state === "paused");
    if (warm && changes.some((each) => !/^\s*(LABEL|EXPOSE)\s/i.test(each)))
      throw new Refusal(400, "a running container is committed with its memory, and what already runs cannot be changed: only LABEL and EXPOSE can. For an image of its disk alone, add --change 'LABEL dev.vxdock.memory=false'");
    const made: ImageMade = { created: now(), config: changed, digests: [], size: parent?.made.size ?? 0, ...(comment ? { comment } : {}), ...(parent ? { parent: parent.id } : {}) };
    const image: Image = { id: `sha256:${hex()}`, refs: [], from: { disk: container.disk }, made };
    if (warm) {
      const machine = await this.machine(container.machine!);
      made.memory = {
        mode: container.made.mode, tty: container.made.config.Tty === true, stdin: container.made.config.OpenStdin === true,
        memory: machine.memory, cpus: machine.cpus, nets: machine.devices.filter((device) => device.kind === "net").length,
        blocks: machine.devices.flatMap((device) => (device.kind === "block" && !device.boot ? [{ name: device.name, at: device.mountAt ?? "" }] : [])),
      };
      const point = await this.cluster.machine.capture(machine, { name: ref ?? container.name, labels: this.imageLabels(image.id, [], made) }, { wait: true });
      image.from = { point: point.id };
    } else {
      const disk = await this.cluster.disk.copy(container.disk, { name: ref ?? container.name, labels: this.imageLabels(image.id, [], made) }, { wait: true });
      image.from = { disk: disk.id };
    }
    if (ref !== undefined) await this.tag(image, ref);
    this.about(container, "commit", { comment: comment ?? "" });
    return image.id;
  }

  // --------------------------------------------------------------- reading them

  async containers(): Promise<Container[]> {
    const [disks, machines] = await Promise.all([
      this.cluster.disk.list({ labels: { [KIND]: "container" } }),
      this.cluster.machine.list({ labels: { [KIND]: "machine" } }),
    ]);
    const of = new Map(machines.map((machine) => [machine.labels?.[ID], machine]));
    return disks
      .flatMap((disk) => {
        const read = this.readContainer(disk, of.get(disk.labels?.[ID]));
        return read === undefined ? [] : [read];
      })
      .sort((a, b) => b.made.created.localeCompare(a.made.created));
  }

  private readContainer(disk: Disk, machine: Machine | undefined): Container | undefined {
    const made = unpack<Made>(disk.labels, "vxdock.made");
    const live = unpack<Live>(disk.labels, "vxdock.live");
    if (made === undefined || live === undefined) return undefined;
    const state =
      live.started === undefined ? "created"
      : live.finished !== undefined || machine === undefined ? "exited"
      : machine.phase === "paused" ? "paused"
      : machine.phase === "running" || machine.wanted === "running" ? "running"
      : "exited";
    return { id: disk.labels![ID]!, name: disk.labels![NAME]!, disk: disk.id, ...(machine ? { machine: machine.id } : {}), state, made, live };
  }

  async container(asked: string): Promise<Container> {
    const all = await this.containers();
    const name = asked.replace(/^\//, "");
    const found = all.find((each) => each.id === name) ?? all.find((each) => each.name === name);
    if (found !== undefined) return found;
    const begins = /^[0-9a-f]+$/.test(name) ? all.filter((each) => each.id.startsWith(name)) : [];
    if (begins.length > 1) throw new Refusal(400, `Multiple IDs found with provided prefix: ${name}`);
    if (begins.length === 0) throw new Refusal(404, `No such container: ${asked}`);
    return begins[0]!;
  }

  async machine(id: MachineId): Promise<OciMachine> {
    return (await this.cluster.machine.get(id)) as OciMachine;
  }

  private async save(container: Container, live: Partial<Live>, name = container.name): Promise<void> {
    container.live = { ...container.live, ...live };
    container.name = name;
    await this.cluster.disk.update(container.disk, { name, labels: this.containerLabels(container.id, name, container.made, container.live) });
  }
  private containerLabels(id: string, name: string, made: Made, live: Live): Record<string, string> {
    try {
      return within({ [KIND]: "container", [ID]: id, [NAME]: name, ...pack("vxdock.made", made), ...pack("vxdock.live", live) });
    } catch (error) {
      if (error instanceof TooLarge) throw new Refusal(400, error.message);
      throw error;
    }
  }

  // ----------------------------------------------------------------- making one

  async create(body: CreateBody, name?: string): Promise<{ id: string; warnings: string[] }> {
    const { HostConfig: host = {}, NetworkingConfig: networking, ...config } = body;
    const warnings: string[] = [];
    if (!config.Image) throw new Refusal(400, "no image specified");
    const image = await this.image(config.Image);
    const id = hex();
    name = name?.replace(/^\//, "") || `vx-${id.slice(0, 10)}`;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(name)) throw new Refusal(400, `Invalid container name (${name}), only [a-zA-Z0-9][a-zA-Z0-9_.-] are allowed`);
    return this.alone(`name ${name}`, async () => {
      const taken = (await this.containers()).find((each) => each.name === name);
      if (taken !== undefined) throw new Refusal(409, `Conflict. The container name "/${name}" is already in use by container "${taken.id}". You have to remove (or rename) that container to be able to reuse that name.`);
      this.refuse(host);
      const memory = image.made.memory;
      if (memory !== undefined) refuseChanges(config, host, image);
      else if (words(config, image.made.config).length === 0) throw new Refusal(400, "no command specified");
      if (host.NanoCpus && host.NanoCpus % 1e9 !== 0) warnings.push("A machine has whole processors: --cpus was rounded up.");
      if (config.Volumes || image.made.config.Volumes) for (const at of Object.keys({ ...image.made.config.Volumes, ...config.Volumes })) this.log(`${name}: ${at} is kept on the container's own disk`);

      const { volumes, copies } = await this.mounts(host, warnings);
      const nets = await this.netsOf(host, networking?.EndpointsConfig ?? {});
      if (memory !== undefined) {
        if (volumes.length > 0 || copies.length > 0) throw new Refusal(400, "an image with memory brings its own mounts: nothing can be mounted into it");
        if (nets.length !== memory.nets) throw new Refusal(400, `the image was made of a container on ${memory.nets} network(s), and wakes up only on as many`);
      }
      const made: Made = {
        created: now(), image: image.id, config, host, volumes, copies,
        mode: memory?.mode ?? modeOf(config, host),
        ...("point" in image.from ? { point: image.from.point } : {}),
      };
      if (memory !== undefined) made.config = { ...config, Tty: memory.tty, OpenStdin: memory.stdin };
      const live: Live = { nets, ports: [] };
      if ("point" in image.from) {
        const point = await this.cluster.point.get(image.from.point);
        for (const block of memory!.blocks) {
          const disk = await this.newVolume(hex(), {}, true, point.disks[block.name]);
          made.volumes.push({ name: disk.name, disk: disk.disk, at: block.at, anonymous: true });
        }
        const from = await this.cluster.image.point(point as Parameters<Client["image"]["point"]>[0]);
        await this.cluster.disk.update(from.disk, { name, labels: this.containerLabels(id, name, made, live) });
      } else await this.cluster.disk.copy(image.from.disk, { name, labels: this.containerLabels(id, name, made, live) }, { wait: true });
      this.about(await this.container(id), "create");
      return { id, warnings };
    });
  }

  private refuse(host: HostConfig): void {
    const no = (what: string) => new Refusal(400, `${what}: a container here is a machine of its own, and there is no such thing between machines`);
    if (host.NetworkMode === "host") throw no("--network host");
    if (host.NetworkMode?.startsWith("container:")) throw no("--network container");
    if (host.PidMode) throw no("--pid");
    if (host.VolumesFrom?.length) throw no("--volumes-from");
    if (host.Devices?.length) throw no("--device");
    if (host.Links?.length) throw new Refusal(400, "links are not supported: put the containers on a network, where they find each other by name");
    for (const at of Object.keys(host.Tmpfs ?? {}))
      if (!/^\/(tmp|run)(\/|$)/.test(at)) throw new Refusal(400, `--tmpfs ${at}: only /tmp and /run are kept in memory, and they always are`);
  }

  private async mounts(host: HostConfig, warnings: string[]): Promise<Pick<Made, "volumes" | "copies">> {
    const volumes: Made["volumes"] = [];
    const copies: Made["copies"] = [];
    const copy = (from: string, at: string, readonly: boolean) => {
      if (!readonly) throw new Refusal(400, `the bind mount ${from}:${at} is writable, and a machine cannot write into this host's files: mount it read-only (:ro) to have it copied in at each start, or use a named volume`);
      copies.push({ from, at });
      warnings.push(`${from} is copied to ${at} at each start: later changes to it are not seen.`);
    };
    const named = async (name: string | undefined, at: string) => {
      const known = name === undefined ? undefined : (await this.volumes()).find((volume) => volume.name === name);
      const volume = known ?? (await this.newVolume(name ?? hex(), {}, name === undefined));
      volumes.push({ name: volume.name, disk: volume.disk, at, anonymous: volume.anonymous });
    };
    for (const bind of host.Binds ?? []) {
      const { from, at, readonly } = parseBind(bind);
      if (isAbsolute(from) || from.startsWith("/")) copy(from, at, readonly);
      else await named(from, at);
    }
    for (const mount of host.Mounts ?? []) {
      if (mount.Type === "bind") copy(mount.Source ?? "", mount.Target, mount.ReadOnly === true);
      else if (mount.Type === "volume") await named(mount.Source || undefined, mount.Target);
      else if (!(mount.Type === "tmpfs" && /^\/(tmp|run)(\/|$)/.test(mount.Target))) throw new Refusal(400, `mounts of type ${mount.Type} are not supported at ${mount.Target}`);
    }
    return { volumes, copies };
  }

  private async netsOf(host: HostConfig, endpoints: Record<string, Endpoint | null>): Promise<Joined[]> {
    const mode = host.NetworkMode ?? "default";
    if (mode === "none") return [];
    const first = mode === "default" ? BRIDGE : mode;
    const others = Object.keys(endpoints).filter((each) => each !== first && !(each === "default" && first === BRIDGE));
    const out: Joined[] = [];
    for (const asked of [first, ...others]) {
      const found = await this.network(asked);
      const endpoint = endpoints[asked];
      out.push({ network: found.id, name: found.name, aliases: endpoint?.Aliases ?? [], ...(endpoint?.IPAMConfig?.IPv4Address ? { ip: endpoint.IPAMConfig.IPv4Address } : {}) });
    }
    return out;
  }

  // ---------------------------------------------------------------- running one

  private async helper(): Promise<{ store: `sto_${string}`; name: string }> {
    return (this.tools ??= (async () => {
      const labels = { [KIND]: "tools" };
      const store = (await this.cluster.secret.listStores({ labels }))[0] ?? (await this.cluster.secret.createStore({ name: "vxdock", labels }));
      await this.cluster.secret.set(store, "vxinit", vxinit());
      return this.cluster.secret.ref(store, "vxinit");
    })().catch((error) => { this.tools = undefined; throw error; }));
  }

  private async device(container: Container, joined: Joined, name: string): Promise<Device> {
    const found = await this.network(joined.network);
    const service = container.made.config.Labels?.["com.docker.compose.service"];
    const names = [...new Set([container.name, container.id.slice(0, 12), container.made.config.Hostname ?? "", service ?? "", ...joined.aliases])].filter(dnsName);
    return this.cluster.machine.device.net({ network: found.network, name, names, egress: !found.internal, ...(joined.ip ? { ip: joined.ip } : {}) });
  }

  /** The container's machine, made if it has none. With `held`, its command waits to be let go. */
  private async boot(container: Container, held: boolean): Promise<MachineId> {
    const { made, live, id, name } = container;
    const labels = { [KIND]: "machine", [ID]: id };
    const devices: Device[] = await Promise.all(live.nets.map((joined, n) => this.device(container, joined, `eth${n}`)));
    made.volumes.forEach((volume, n) => devices.push(this.cluster.machine.device.block({ disk: volume.disk, name: `vol${n}`, mountAt: volume.at })));
    let machine: OciMachine;
    try {
      if (made.point !== undefined) {
        const point = await this.cluster.point.get(made.point);
        const from = await this.cluster.image.point(point as Parameters<Client["image"]["point"]>[0], { disk: container.disk });
        machine = await this.cluster.machine.create({ name, labels, from: from as unknown as OciResume, devices });
      } else {
        const image = (await this.images()).find((each) => each.id === made.image)?.made.config ?? {};
        const argv = words(made.config, image);
        const user = made.config.User || image.User;
        const workdir = made.config.WorkingDir || image.WorkingDir || "/";
        const restarts = { always: "restart", "unless-stopped": "restart", "on-failure": "restart-on-failure" }[made.host.RestartPolicy?.Name ?? ""] as "restart" | "restart-on-failure" | undefined;
        machine = await this.cluster.machine.create({
          name, labels, devices,
          from: await this.cluster.image.oci(container.disk),
          cpus: Math.max(1, made.host.CpuCount || Math.ceil((made.host.NanoCpus ?? 0) / 1e9)),
          memory: Math.ceil((made.host.Memory || DEFAULT_MEMORY) / MiB(2)) * MiB(2),
          command: [INIT],
          args: made.mode === "session" ? ["stay"] : [...(held ? ["wait"] : []), made.host.Init === false ? "bare" : "now", ...argv],
          workdir, ...(user && made.mode === "service" ? { user } : {}),
          env: envOf(image.Env, made.config.Env),
          files: [{ path: INIT, secret: await this.helper(), mode: 0o755 }],
          whenItEnds: restarts ?? "stop",
        });
      }
    } catch (error) {
      if (failed(error) && error.failure.code === "disk-in-use")
        throw new Refusal(409, `a volume of ${name} is in use: a volume is a disk, and one machine has it at a time`);
      throw error;
    }
    container.machine = machine.id;
    try {
      await this.up(machine.id);
    } catch (error) {
      await this.cluster.machine.stop(machine.id, { force: true, wait: true }).catch(() => undefined);
      await this.cluster.machine.remove(machine.id).catch(() => undefined);
      delete container.machine;
      throw error;
    }
    return machine.id;
  }

  private async up(machine: MachineId): Promise<void> {
    for await (const seen of this.cluster.machine.watch(machine, { signal: AbortSignal.timeout(60_000) })) {
      if (seen.phase === "running" || (seen as OciMachine).ended !== undefined) return;
      if (seen.calledOff?.doing === "start") throw new Refusal(500, `the machine did not start: ${seen.calledOff.why}`);
    }
  }

  /** A created container whose machine is up and waits: where files can be put before it starts. */
  private async held(container: Container): Promise<MachineId> {
    if (container.machine !== undefined) return container.machine;
    if (container.made.point !== undefined) throw new Refusal(409, "an image with memory goes on where it was: start the container first");
    return this.boot(container, true);
  }

  async start(asked: string, size?: { columns: number; rows: number }): Promise<boolean> {
    const { id } = await this.container(asked);
    await this.running.get(id)?.ending;
    return this.alone(id, async () => {
      const container = await this.container(id);
      if (container.state === "running") return false;
      if (container.state === "paused") throw new Refusal(409, "cannot start a paused container, try unpause instead");
      const { made } = container;
      const earlier = this.written(container);
      const running: Running = { machine: "mch_", hub: new Hub(), earlier, listeners: [], sockets: new Set(), stop: new AbortController(), stopping: false, restarts: 0 };
      this.running.set(id, running);
      try {
        const published = await this.listen(container);
        running.listeners = published.listeners;
        running.sockets = published.sockets;
        const first = container.live.started === undefined;
        const fresh = first && made.point === undefined ? made.volumes : [];
        let machine = container.machine;
        const isHeld = machine !== undefined && first;
        if (machine === undefined) machine = await this.boot(container, fresh.length > 0 || made.copies.length > 0 || Boolean(made.host.ExtraHosts?.length));
        else if (!isHeld) {
          await this.cluster.machine.start(machine);
          await this.up(machine);
        }
        running.machine = machine;
        for (const volume of fresh) await this.cluster.machine.fs.remove(machine, posix.join(volume.at, "lost+found"), { recursive: true, user: ROOT }).catch(() => undefined);
        for (const copy of made.copies) await this.guest.unpack(machine, await hostEntries(copy.from, copy.at));
        if (made.host.ExtraHosts?.length) await this.hosts(machine, made.host.ExtraHosts);
        await this.save(container, { started: now(), finished: undefined, code: undefined, error: undefined, ports: published.ports } as Partial<Live>);
        if (made.mode === "session") await this.session(container, running, machine, size);
        else {
          this.follow(id, running);
          if (made.point === undefined) await this.guest.open(machine).catch(() => undefined);
        }
      } catch (error) {
        this.letGo(running);
        this.running.delete(id);
        running.hub.end();
        // Nothing of it runs on. One that never got a machine is still as it was created.
        if (container.machine !== undefined) await this.cluster.machine.stop(container.machine, { force: true, wait: true }).catch(() => undefined);
        const over = container.machine === undefined ? {} : { started: container.live.started ?? now(), finished: now() };
        await this.save(container, { ...over, code: 128, error: (error as Error).message }).catch(() => undefined);
        if (made.host.AutoRemove) await this.erase(container, true).catch(() => undefined);
        this.bus.emit(`failed ${id}`);
        this.bus.emit(`ended ${id}`, 128);
        throw error;
      }
      this.about(container, "start");
      this.bus.emit(`started ${id}`);
      this.checkHealth(container, running);
      return true;
    });
  }

  private async hosts(machine: MachineId, hosts: string[]): Promise<void> {
    const had = await this.cluster.machine.fs.readText(machine, "/etc/hosts", { user: ROOT });
    const lines = hosts.map((pair) => {
      const at = pair.search(/[:=]/);
      const ip = pair.slice(at + 1);
      if (net.isIP(ip) === 0) throw new Refusal(400, `invalid IP address in add-host: "${ip}"`);
      return `${ip}\t${pair.slice(0, at)}\n`;
    });
    await this.cluster.machine.fs.write(machine, "/etc/hosts", `${had.replace(/\n?$/, "\n")}${lines.join("")}`, { user: ROOT });
  }

  /** The container's own process, as a kept exec: it lives on when this daemon does not. */
  private async session(container: Container, running: Running, machine: MachineId, size?: { columns: number; rows: number }): Promise<void> {
    const { config, point, image: from } = container.made;
    if (point !== undefined) {
      running.process = await this.cluster.machine.join(machine, MAIN);
      if (size !== undefined && config.Tty) await running.process.resize(size).catch(() => undefined);
    } else {
      const image = (await this.images()).find((each) => each.id === from)?.made.config ?? {};
      const user = config.User || image.User;
      running.process = await this.cluster.machine.spawn(machine, [INIT, "bare", ...words(config, image)], {
        as: MAIN, keep: true, cwd: config.WorkingDir || image.WorkingDir || "/",
        ...(user ? { user } : { user: ROOT }),
        ...(config.Tty ? { terminal: size ?? { columns: 80, rows: 24 } } : {}),
      });
    }
    if (!config.OpenStdin) await running.process.end().catch(() => undefined);
    this.read(container.id, running, running.process);
  }

  private read(id: string, running: Running, process: Process): void {
    const pump = async (from: AsyncIterable<Uint8Array>, stream: Stream) => {
      for await (const bytes of from) running.hub.say({ at: new Date(), stream, bytes });
    };
    void (async () => {
      const [ending] = await Promise.all([process.exit, pump(process.output, 1).catch(() => undefined), pump(process.errors, 2).catch(() => undefined)]);
      if ("taken" in ending || this.closing.signal.aborted) return;
      await this.ended(id, "code" in ending ? ending.code : 128 + (SIGNALS[ending.signal.toUpperCase().replace(/^SIG/, "")] ?? 0));
    })().catch((error) => { if (!this.closing.signal.aborted) this.log(`${id.slice(0, 12)}: ${error.message}`); });
  }

  /** Follows what the machine's command writes, across its restarts. */
  private follow(id: string, running: Running): void {
    void (async () => {
      let last = 0;
      while (!running.stop.signal.aborted) {
        try {
          for await (const { at, stream, line } of this.cluster.machine.logs(running.machine, { follow: true, signal: running.stop.signal })) {
            if (at.getTime() < last) continue;
            last = at.getTime();
            const ending = endingIn(line);
            const bytes = Buffer.from(ending === undefined ? `${line}\n` : ending.before);
            if (bytes.length > 0) running.hub.say({ at, stream: stream === "output" ? 1 : 2, bytes });
            if (ending !== undefined) this.commandEnded(id, running, ending.code);
          }
        } catch {
          // The machine stops or restarts, and `ended` says which.
        }
        last += 1;
        if (!running.stop.signal.aborted) await new Promise((done) => setTimeout(done, 100));
      }
    })().catch((error) => this.log(`${id.slice(0, 12)}: ${error.message}`));
  }

  /** virtax's restart policy may start it again; if not, this is the end of the container. */
  private commandEnded(id: string, running: Running, code: number): void {
    void (async () => {
      const container = await this.container(id);
      const policy = container.made.host.RestartPolicy?.Name ?? "no";
      const again = !running.stopping && (policy === "always" || policy === "unless-stopped" || (policy === "on-failure" && code !== 0));
      if (!again) return this.ended(id, code);
      running.restarts++;
      this.about(container, "die", { exitCode: String(code) });
    })().catch((error) => this.log(`${id.slice(0, 12)}: ${error.message}`));
  }

  private async takeUp(container: Container): Promise<void> {
    const running: Running = { machine: container.machine!, hub: new Hub(), earlier: [], listeners: [], sockets: new Set(), stop: new AbortController(), stopping: false, restarts: 0 };
    this.running.set(container.id, running);
    const published = await this.listen(container, container.live.ports);
    running.listeners = published.listeners;
    running.sockets = published.sockets;
    if (container.made.mode === "session") {
      try {
        running.process = await this.cluster.machine.join(running.machine, MAIN);
        this.read(container.id, running, running.process);
      } catch (error) {
        if (!failed(error) || error.failure.code !== "no-such-exec") throw error;
        await this.ended(container.id, 255, "it ended while no daemon was there to see how");
        return;
      }
    } else this.follow(container.id, running);
    this.checkHealth(container, running);
  }

  private letGo(running: Running): void {
    running.stop.abort();
    for (const listener of running.listeners) listener.close();
    for (const socket of running.sockets) socket.destroy();
  }

  /** The container's process is over: `code` says how when it was a session's. */
  private ended(id: string, code?: number, error?: string): Promise<void> {
    const running = this.running.get(id);
    if (running?.ending !== undefined) return running.ending;
    const does = async () => {
      const container = await this.container(id);
      if (container.live.finished !== undefined || container.live.started === undefined) return;
      const machine = container.machine === undefined ? undefined : await this.machine(container.machine).catch(() => undefined);
      if (machine !== undefined && machine.phase !== "stopped") {
        // vxinit has synced the disks of a service already, and those of a container that goes away need none.
        if (container.made.mode === "session" && (!container.made.host.AutoRemove || container.made.volumes.length > 0))
          await this.cluster.machine.exec(machine.id, [INIT, "sync"], { user: ROOT, timeout: 30 }).catch(() => undefined);
        await this.cluster.machine.stop(machine.id, { force: true, wait: true });
      }
      if (code === undefined) {
        // Nobody was there to hear it, so it is read where vxinit left it.
        const left = container.made.host.Init === false ? "" : await this.withFiles(id, (at) => this.cluster.machine.fs.readText(at, ENDED, { user: ROOT }), true).catch(() => "");
        if (/^\d+\n$/.test(left)) code = Number(left);
        else { code = 255; error = "how it ended is not known"; }
      }
      await this.save(container, { finished: now(), code, ports: [], ...(error ? { error } : {}) });
      if (running !== undefined) {
        this.letGo(running);
        running.hub.end();
      }
      this.about(container, "die", { exitCode: String(code) });
      this.bus.emit(`ended ${id}`, code);
      if (container.made.host.AutoRemove) await this.erase(container, true);
    };
    const ending = does();
    if (running !== undefined) running.ending = ending;
    return ending;
  }

  /** All it wrote that is still kept. What an ended container wrote is kept while this daemon lives. */
  written(container: Container): Said[] {
    const running = this.running.get(container.id);
    return running === undefined ? [] : [...running.earlier, ...running.hub.said];
  }
  output(container: Container): Hub {
    const hub = this.running.get(container.id)?.hub;
    if (hub !== undefined) return hub;
    const none = new Hub();
    none.end();
    return none;
  }
  process(id: string): Process | undefined {
    return this.running.get(id)?.process;
  }
  restarts(id: string): number {
    return this.running.get(id)?.restarts ?? 0;
  }
  health(id: string): HealthState | undefined {
    return this.running.get(id)?.health;
  }

  /** Resolves with the hub once the container runs, and with nothing if it does not start. */
  async started(container: Container, signal: AbortSignal): Promise<Hub | undefined> {
    if (container.state === "running" || container.state === "paused") return this.output(container);
    return new Promise((done) => {
      const yes = () => { over(); done(this.running.get(container.id)?.hub); };
      const no = () => { over(); done(undefined); };
      const over = () => {
        this.bus.off(`started ${container.id}`, yes).off(`failed ${container.id}`, no);
        signal.removeEventListener("abort", no);
      };
      this.bus.once(`started ${container.id}`, yes).once(`failed ${container.id}`, no);
      signal.addEventListener("abort", no, { once: true });
    });
  }

  /** Waits for its end; `next` even when it does not run now. */
  async wait(asked: string, condition: string, signal: AbortSignal, ready: () => void): Promise<number> {
    const container = await this.container(asked);
    const event = condition === "removed" ? "removed" : "ended";
    let code = container.live.code ?? 0;
    const over = new Promise<void>((done) => {
      const yes = (how?: number) => { code = how ?? code; signal.removeEventListener("abort", no); done(); };
      const no = () => { this.bus.off(`${event} ${container.id}`, yes); done(); };
      this.bus.once(`${event} ${container.id}`, yes);
      signal.addEventListener("abort", no, { once: true });
    });
    ready();
    const runs = container.state === "running" || container.state === "paused";
    if (event === "removed" || condition === "next-exit" || runs) await over;
    return code;
  }

  async stop(asked: string, { signal, grace }: { signal?: string; grace?: number }): Promise<boolean> {
    const container = await this.container(asked);
    if (container.state === "created" || container.state === "exited") return false;
    if (container.state === "paused") await this.cluster.machine.resume(container.machine!, { wait: true });
    const image = (await this.images()).find((each) => each.id === container.made.image)?.made.config;
    const number = signalNumber(signal ?? container.made.config.StopSignal ?? image?.StopSignal ?? "TERM");
    const seconds = grace ?? (container.made.config as { StopTimeout?: number }).StopTimeout ?? 10;
    const over = this.over(container.id);
    const running = this.running.get(container.id);
    if (running !== undefined) running.stopping = true;
    await this.send(container, number).catch((error) => this.log(`${container.name}: ${error.message}`));
    const timer = setTimeout(() => void this.force(container), Math.max(0, seconds) * 1000);
    await over.finally(() => clearTimeout(timer));
    this.about(container, "stop");
    return true;
  }

  private over(id: string): Promise<void> {
    return new Promise((done) => this.bus.once(`ended ${id}`, () => done()));
  }
  /** KILL for the command, and the machine's plug if that is not enough. */
  private async force(container: Container): Promise<void> {
    const running = this.running.get(container.id);
    if (running !== undefined) running.stopping = true;
    const over = this.over(container.id).then(() => true);
    if (container.made.host.Init !== false) await this.send(container, 9).catch(() => undefined);
    if (!(await Promise.race([over, new Promise<false>((done) => setTimeout(done, container.made.host.Init === false ? 0 : 3000, false))]))) await this.ended(container.id, 137);
  }
  private async send(container: Container, number: number): Promise<void> {
    if (container.made.mode === "session") {
      const known = { 1: "HUP", 2: "INT", 9: "KILL", 15: "TERM" }[number] as "HUP" | "INT" | "KILL" | "TERM" | undefined;
      if (known === undefined) throw new Refusal(400, `a container run in the foreground takes the signals HUP, INT, TERM and KILL, not ${number}`);
      await this.process(container.id)?.signal(known);
    } else await this.guest.signal(container.machine!, number);
  }

  async kill(asked: string, signal: string): Promise<void> {
    const container = await this.container(asked);
    if (container.state !== "running" && container.state !== "paused") throw new Refusal(409, `cannot kill container: ${asked}: container ${container.id} is not running`);
    const number = signalNumber(signal);
    this.about(container, "kill", { signal: String(number) });
    if (container.state === "paused") await this.cluster.machine.resume(container.machine!, { wait: true });
    if (number === 9) await this.force(container);
    else await this.send(container, number);
  }

  async pause(asked: string, on: boolean): Promise<void> {
    const container = await this.container(asked);
    if (container.state !== (on ? "running" : "paused")) throw new Refusal(409, `container ${container.id} is ${on ? "not running" : "not paused"}`);
    await (on ? this.cluster.machine.pause(container.machine!, { wait: true }) : this.cluster.machine.resume(container.machine!, { wait: true }));
    this.about(container, on ? "pause" : "unpause");
  }

  async rename(asked: string, name: string): Promise<void> {
    const container = await this.container(asked);
    name = name.replace(/^\//, "");
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(name)) throw new Refusal(400, `Invalid container name (${name})`);
    if ((await this.containers()).some((each) => each.name === name)) throw new Refusal(409, `Conflict. The container name "/${name}" is already in use`);
    await this.alone(container.id, async () => {
      await this.save(await this.container(container.id), {}, name);
      container.name = name;
      if (container.machine !== undefined) {
        const machine = await this.machine(container.machine);
        for (const [n, joined] of container.live.nets.entries()) {
          const device = (await this.device(container, joined, `eth${n}`)) as { names?: readonly string[] };
          if (machine.devices.some((each) => each.name === `eth${n}`)) await this.cluster.machine.setNames(machine, `eth${n}`, device.names ?? []);
        }
      }
    });
    this.about(container, "rename");
  }

  async remove(asked: string, { force, volumes }: { force: boolean; volumes: boolean }): Promise<void> {
    let container = await this.container(asked);
    if (container.state === "running" || container.state === "paused") {
      if (!force) throw new Refusal(409, `cannot remove container "${container.name}": container is running: stop the container before removing or force remove`);
      const removed = container.made.host.AutoRemove;
      await this.kill(container.id, "KILL");
      if (removed) return;
      container = await this.container(container.id);
    }
    await this.alone(container.id, () => this.erase(container, volumes));
  }

  private async erase(container: Container, volumes: boolean): Promise<void> {
    if (container.machine !== undefined) {
      await this.cluster.machine.stop(container.machine, { force: true, wait: true }).catch(() => undefined);
      await this.cluster.machine.remove(container.machine);
    }
    await this.cluster.disk.remove(container.disk);
    if (volumes) for (const volume of container.made.volumes) if (volume.anonymous) await this.cluster.disk.remove(volume.disk).catch(() => undefined);
    this.running.delete(container.id);
    this.about(container, "destroy");
    this.bus.emit(`removed ${container.id}`, container.live.code);
  }

  // ---------------------------------------------------------------------- ports

  private async listen(container: Container, again?: Live["ports"]): Promise<{ listeners: net.Server[]; sockets: Set<net.Socket>; ports: Live["ports"] }> {
    const asked: Live["ports"] = again ? [...again] : [];
    if (again === undefined)
      for (const [spec, bindings] of Object.entries(container.made.host.PortBindings ?? {})) {
        const [port = "", protocol = "tcp"] = spec.split("/");
        if (protocol !== "tcp") throw new Refusal(400, `only TCP ports can be published, not ${spec}`);
        for (const binding of bindings ?? [{}]) asked.push({ ip: binding.HostIp || this.publishOn, host: Number(binding.HostPort?.split("-")[0] || 0), port: Number(port) });
      }
    const listeners: net.Server[] = [];
    const sockets = new Set<net.Socket>();
    const ports: Live["ports"] = [];
    try {
      for (const { ip, host, port } of asked) {
        const server = net.createServer({ allowHalfOpen: true, noDelay: true }, (socket) => void this.carry(container.id, port, socket, sockets));
        await new Promise<void>((done, no) => {
          server.once("error", (error: NodeJS.ErrnoException) =>
            no(new Refusal(500, `failed to bind host port ${ip}:${host}/tcp: ${error.code === "EADDRINUSE" ? "address already in use" : error.message}`)));
          server.listen(host, ip, done);
        });
        listeners.push(server);
        ports.push({ ip, host: (server.address() as net.AddressInfo).port, port });
      }
    } catch (error) {
      for (const listener of listeners) listener.close();
      throw error;
    }
    return { listeners, sockets, ports };
  }

  /** One connection to a published port, through the cluster's API into the machine. */
  private async carry(id: string, port: number, socket: net.Socket, sockets: Set<net.Socket>): Promise<void> {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
    try {
      const tunnel = await this.cluster.machine.tunnel(this.running.get(id)!.machine, port);
      socket.on("close", () => void tunnel.close().catch(() => undefined));
      // Both ways at once, so that either one failing (nothing listens there, a reset) ends the other.
      await Promise.all([
        (async () => {
          for await (const bytes of tunnel.output) if (!socket.write(bytes)) await drained(socket);
          socket.end();
        })(),
        (async () => {
          for await (const bytes of socket.iterator({ destroyOnReturn: false })) await tunnel.write(bytes as Buffer);
          await tunnel.end();
        })(),
      ]);
    } catch {
      socket.destroy();
    }
  }

  // --------------------------------------------------------------------- health

  healthOf(container: Container, image?: ImageConfig): ImageConfig["Healthcheck"] {
    const asked = container.made.config.Healthcheck;
    const base = asked?.Test?.length ? asked : { ...image?.Healthcheck, ...asked };
    return base.Test?.length && base.Test[0] !== "NONE" ? base : undefined;
  }

  private checkHealth(container: Container, running: Running): void {
    void (async () => {
      const image = (await this.images()).find((each) => each.id === container.made.image)?.made.config;
      const check = this.healthOf(container, image);
      if (check === undefined) return;
      const seconds = (of: number | undefined, otherwise: number) => (of ? of / 1e6 : otherwise * 1000);
      const health: HealthState = (running.health = { Status: "starting", FailingStreak: 0, Log: [] });
      const command = check.Test![0] === "CMD-SHELL" ? ["/bin/sh", "-c", check.Test!.slice(1).join(" ")] : check.Test!.slice(1);
      const began = Date.now();
      const { signal } = running.stop;
      while (!signal.aborted) {
        const early = health.Status === "starting" && Date.now() - began < seconds(check.StartPeriod, 0);
        await new Promise<void>((done) => {
          const timer = setTimeout(done, early ? seconds(check.StartInterval, 5) : seconds(check.Interval, 30));
          signal.addEventListener("abort", () => { clearTimeout(timer); done(); }, { once: true });
        });
        if (signal.aborted) return;
        const Start = now();
        const said = await this.cluster.machine
          .exec(running.machine, command, { ...this.inside(container, image), timeout: seconds(check.Timeout, 30) / 1000, signal })
          .catch((error: Error) => ({ code: 1, output: Buffer.from(error.message), errors: Buffer.alloc(0) }));
        if (signal.aborted) return;
        health.Log.push({ Start, End: now(), ExitCode: said.code, Output: Buffer.concat([said.output, said.errors]).toString().slice(0, 4096) });
        health.Log.splice(0, health.Log.length - 5);
        const before = health.Status;
        if (said.code === 0) { health.FailingStreak = 0; health.Status = "healthy"; }
        else if (!early && ++health.FailingStreak >= (check.Retries || 3)) health.Status = "unhealthy";
        if (health.Status !== before) this.about(container, `health_status: ${health.Status}`);
      }
    })().catch((error) => this.log(`${container.name}: its health: ${error.message}`));
  }

  /** Who and where an exec of a container is, when it does not say. */
  inside(container: Container, image?: ImageConfig): { user: string; cwd: string } {
    return { user: container.made.config.User || image?.User || ROOT, cwd: container.made.config.WorkingDir || image?.WorkingDir || "/" };
  }

  // ---------------------------------------------------------------------- files

  /** Does something with a machine that has the container's files, whatever state it is in. */
  async withFiles<T>(asked: string, does: (machine: MachineId) => Promise<T>, over = false): Promise<T> {
    const container = await this.container(asked);
    if (container.state === "running" && !over) return does(container.machine!);
    if (container.state === "paused") throw new Refusal(409, `container ${container.id} is paused: unpause it first`);
    if (container.state === "created" && container.made.point === undefined) return this.alone(container.id, async () => does(await this.held(await this.container(container.id))));
    // It has ended: its files are read from a copy of its disk, in a machine made for that.
    // Labels of its own: without any, a copy has those of the container, and would be listed as one.
    const labels = { [KIND]: "files" };
    const disk = await this.cluster.disk.copy(container.disk, { name: `${container.name} files`, labels }, { wait: true });
    const machine = await this.cluster.machine.create({
      name: `${container.name} files`, labels, from: await this.cluster.image.oci(disk), cpus: 1, memory: MiB(256),
      command: [INIT], args: ["stay"], user: ROOT, workdir: "/", files: [{ path: INIT, secret: await this.helper(), mode: 0o755 }],
    });
    try {
      await this.up(machine.id);
      return await does(machine.id);
    } finally {
      await this.cluster.machine.stop(machine, { force: true, wait: true }).catch(() => undefined);
      await this.cluster.machine.remove(machine, { disks: "boot" }).catch((error) => this.log(`${machine.id} was not removed: ${error.message}`));
    }
  }

  async put(asked: string, at: string, entries: Entry[]): Promise<void> {
    const { state } = await this.container(asked);
    if (state === "exited") throw new Refusal(409, "the container has ended: start it before copying into it");
    await this.withFiles(asked, async (machine) => {
      const found = await this.guest.stat(machine, at);
      if (!found.isDir && found.target !== "directory") throw new Refusal(400, "extraction point is not a directory");
      await this.guest.unpack(machine, under(at, entries));
    });
  }

  // ------------------------------------------------------------------- networks

  async networks(): Promise<Net[]> {
    const read = async () =>
      (await this.cluster.network.list({ labels: { [KIND]: "network" } })).map((network): Net => {
        const made = unpack<{ created: string; labels: Record<string, string>; internal: boolean }>(network.labels, "vxdock.made")!;
        return { id: network.labels![ID]!, name: network.labels![NAME]!, network, ...made };
      });
    const found = await read();
    if (found.some((each) => each.name === BRIDGE)) return found;
    return this.alone(`network ${BRIDGE}`, async () => {
      if (!(await read()).some((each) => each.name === BRIDGE)) await this.newNetwork(BRIDGE, {});
      return read();
    });
  }
  async network(asked: string): Promise<Net> {
    const all = await this.networks();
    const name = asked === "default" ? BRIDGE : asked;
    const found = all.find((each) => each.name === name || each.id === name) ?? (name.length >= 4 ? all.find((each) => each.id.startsWith(name)) : undefined);
    if (found === undefined) throw new Refusal(404, `network ${asked} not found`);
    return found;
  }
  private async newNetwork(name: string, { range, labels = {}, internal = false }: { range?: string; labels?: Record<string, string>; internal?: boolean }): Promise<string> {
    const id = hex();
    await this.cluster.network.create({ name, labels: within({ [KIND]: "network", [ID]: id, [NAME]: name, ...pack("vxdock.made", { created: now(), labels, internal }) }), ...(range ? { range } : {}) });
    return id;
  }
  async createNetwork(name: string, options: { range?: string; labels?: Record<string, string>; internal?: boolean }): Promise<string> {
    return this.alone(`network ${name}`, async () => {
      if ((await this.networks()).some((each) => each.name === name)) throw new Refusal(409, `network with name ${name} already exists`);
      const id = await this.newNetwork(name, options);
      this.emit("network", "create", id, { name, type: "bridge" });
      return id;
    });
  }
  async removeNetwork(asked: string): Promise<void> {
    const found = await this.network(asked);
    if (found.name === BRIDGE) throw new Refusal(403, `${BRIDGE} is a pre-defined network and cannot be removed`);
    const user = (await this.containers()).find((each) => each.state !== "exited" && each.live.nets.some((joined) => joined.network === found.id));
    if (user !== undefined) throw new Refusal(403, `error while removing network: network ${found.name} has active endpoints (name:"${user.name}" id:"${user.id.slice(0, 12)}")`);
    await this.cluster.network.remove(found.network);
    this.emit("network", "destroy", found.id, { name: found.name, type: "bridge" });
  }
  async join(asked: string, id: string, endpoint: Endpoint): Promise<void> {
    const found = await this.network(asked);
    const { id: whole } = await this.container(id);
    await this.alone(whole, async () => {
      const container = await this.container(whole);
      if (container.live.nets.some((joined) => joined.network === found.id)) throw new Refusal(403, `endpoint with name ${container.name} already exists in network ${found.name}`);
      const joined: Joined = { network: found.id, name: found.name, aliases: endpoint.Aliases ?? [], ...(endpoint.IPAMConfig?.IPv4Address ? { ip: endpoint.IPAMConfig.IPv4Address } : {}) };
      const nets = [...container.live.nets, joined];
      if (container.machine !== undefined) await this.cluster.machine.addDevice(container.machine, await this.device(container, joined, `eth${container.live.nets.length}`));
      await this.save(container, { nets });
    });
    this.emit("network", "connect", found.id, { name: found.name, container: whole });
  }
  async leave(asked: string, id: string): Promise<void> {
    const found = await this.network(asked);
    const { id: whole } = await this.container(id);
    await this.alone(whole, async () => {
      const container = await this.container(whole);
      const at = container.live.nets.findIndex((joined) => joined.network === found.id);
      if (at < 0) throw new Refusal(403, `container ${whole} is not connected to network ${found.name}`);
      if (container.machine !== undefined) {
        const machine = await this.machine(container.machine);
        const device = machine.devices.find((each) => each.kind === "net" && each.network === found.network.id);
        if (device !== undefined) await this.cluster.machine.removeDevice(machine, device.name);
      }
      await this.save(container, { nets: container.live.nets.toSpliced(at, 1) });
    });
    this.emit("network", "disconnect", found.id, { name: found.name, container: whole });
  }

  // -------------------------------------------------------------------- volumes

  async volumes(): Promise<Volume[]> {
    return (await this.cluster.disk.list({ labels: { [KIND]: "volume" } })).map((disk) => ({ name: disk.labels![NAME]!, disk: disk.id, ...unpack<Pick<Volume, "labels" | "created" | "anonymous">>(disk.labels, "vxdock.made")! }));
  }
  async volume(name: string): Promise<Volume> {
    const found = (await this.volumes()).find((each) => each.name === name);
    if (found === undefined) throw new Refusal(404, `get ${name}: no such volume`);
    return found;
  }
  async newVolume(name: string, labels: Record<string, string>, anonymous = false, from?: DiskId, size = VOLUME_SIZE): Promise<Volume> {
    return this.alone(`volume ${name}`, async () => {
      const known = (await this.volumes()).find((each) => each.name === name);
      if (known !== undefined) return known;
      const made = { created: now(), labels, anonymous };
      const described = { name: `volume ${name.slice(0, 64)}`, labels: within({ [KIND]: "volume", [NAME]: name, ...pack("vxdock.made", made) }) };
      const disk = from === undefined ? await this.cluster.disk.create({ size, ...described }, { wait: true }) : await this.cluster.disk.copy(from, described, { wait: true });
      this.emit("volume", "create", name, { driver: "local" });
      return { name, disk: disk.id, ...made };
    });
  }
  async removeVolume(name: string, force = false): Promise<void> {
    const found = await this.volume(name).catch((error) => { if (force) return undefined; throw error; });
    if (found === undefined) return;
    const users = (await this.containers()).filter((container) => container.made.volumes.some((each) => each.name === name));
    if (users.length > 0) throw new Refusal(409, `remove ${name}: volume is in use - [${users.map((each) => each.id).join(", ")}]`);
    await this.cluster.disk.remove(found.disk);
    this.emit("volume", "destroy", name, { driver: "local" });
  }
}

/** What of a container's configuration its image takes over. */
function imagePart(config: ContainerConfig, image: ImageConfig | undefined): ImageConfig {
  const out: ImageConfig = {
    Env: Object.entries(envOf(image?.Env, config.Env)).map(([key, value]) => `${key}=${value}`),
    Labels: { ...image?.Labels, ...config.Labels },
    ExposedPorts: { ...image?.ExposedPorts, ...config.ExposedPorts },
  };
  if (config.Cmd?.length || config.Entrypoint?.length) { out.Cmd = config.Cmd ?? []; if (config.Entrypoint?.length) out.Entrypoint = config.Entrypoint; }
  if (config.WorkingDir) out.WorkingDir = config.WorkingDir;
  if (config.User) out.User = config.User;
  if (config.Healthcheck) out.Healthcheck = config.Healthcheck;
  if (config.StopSignal) out.StopSignal = config.StopSignal;
  return out;
}

/** `docker commit --change`: the Dockerfile instructions that change a configuration. */
export function change(config: ImageConfig, changes: string[]): ImageConfig {
  const out = { ...config };
  const list = (rest: string): string[] => {
    if (rest.startsWith("[")) try { return JSON.parse(rest) as string[]; } catch { /* the shell form */ }
    return ["/bin/sh", "-c", rest];
  };
  const pairs = (rest: string): [string, string][] =>
    /^[^\s=]+\s/.test(rest) ? [[rest.split(/\s/, 1)[0]!, rest.replace(/^\S+\s+/, "")]]
    : [...rest.matchAll(/([^\s=]+)=("(?:[^"\\]|\\.)*"|'[^']*'|\S*)/g)].map(([, key, value]) => [key!, value!.replace(/^(["'])([\s\S]*)\1$/, "$2").replace(/\\(.)/g, "$1")]);
  for (const line of changes.flatMap((each) => each.split("\n")).filter((each) => each.trim() !== "")) {
    const [, word = "", rest = ""] = /^\s*(\w+)\s+([\s\S]+?)\s*$/.exec(line) ?? [];
    switch (word.toUpperCase()) {
      case "CMD": out.Cmd = list(rest); break;
      case "ENTRYPOINT": out.Entrypoint = list(rest); break;
      case "ENV": out.Env = Object.entries(envOf(out.Env, pairs(rest).map(([key, value]) => `${key}=${value}`))).map(([key, value]) => `${key}=${value}`); break;
      case "LABEL": out.Labels = { ...out.Labels, ...Object.fromEntries(pairs(rest)) }; break;
      case "EXPOSE": out.ExposedPorts = { ...out.ExposedPorts, ...Object.fromEntries(rest.split(/\s+/).map((port) => [port.includes("/") ? port : `${port}/tcp`, {}])) }; break;
      case "WORKDIR": out.WorkingDir = rest; break;
      case "USER": out.User = rest; break;
      case "STOPSIGNAL": out.StopSignal = rest; break;
      default: throw new Refusal(400, `${word || line} is not a change that can be made`);
    }
  }
  return out;
}

/** What wakes up goes on as it was: what docker would change at the start cannot be. */
function refuseChanges(config: ContainerConfig, host: HostConfig, image: Image): void {
  const no = (what: string) => new Refusal(400, `${what} cannot be given: ${image.refs[0] ?? image.id.slice(7, 19)} holds the memory of a running container, and goes on where that was`);
  const same = (a: string[] | null | undefined, b: string[] | null | undefined) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
  const own = image.made.config;
  if (config.Cmd?.length && !same(config.Cmd, own.Cmd)) throw no("a command");
  if (config.Entrypoint?.length && !same(config.Entrypoint, own.Entrypoint)) throw no("an entrypoint");
  if ((config.Env ?? []).some((pair) => !own.Env?.includes(pair))) throw no("an environment");
  if (config.User && config.User !== own.User) throw no("a user");
  if (config.WorkingDir && config.WorkingDir !== own.WorkingDir) throw no("a directory");
  if (host.Memory && host.Memory !== image.made.memory!.memory) throw no("another size of memory");
  if (host.NanoCpus && host.NanoCpus !== image.made.memory!.cpus * 1e9) throw no("another number of processors");
  if (!["", "no", undefined].includes(host.RestartPolicy?.Name)) throw no("a restart policy");
}

/** The entries of an archive as absolute paths below `at`, never above it. */
export function under(at: string, entries: Entry[]): Entry[] {
  const place = (name: string) => posix.join(at, posix.normalize(`/${name}`)).replace(/(?<=.)\/$/, "");
  return entries
    .map((entry) => ({ ...entry, name: place(entry.name), link: entry.type === "h" ? place(entry.link) : entry.link }))
    .filter((entry) => entry.name !== posix.normalize(at).replace(/(?<=.)\/$/, "") && entry.name !== "/");
}

/** A file or a directory of the daemon's host, to be put at `at`. */
export async function hostEntries(from: string, at: string): Promise<Entry[]> {
  const out: Entry[] = [];
  const walk = async (path: string, name: string): Promise<void> => {
    const found = await lstat(path).catch(() => undefined);
    if (found === undefined) throw new Refusal(400, `invalid mount config for type "bind": bind source path does not exist: ${from}`);
    const common = { name, link: "", mode: found.mode & 0o7777, uid: 0, gid: 0, mtime: Math.floor(found.mtimeMs / 1000), data: Buffer.alloc(0) };
    if (found.isDirectory()) {
      out.push({ ...common, type: "d" });
      for (const each of await readdir(path)) await walk(join(path, each), posix.join(name, each));
    } else if (found.isSymbolicLink()) {
      if (path === from) return walk(await import("node:fs/promises").then((fs) => fs.realpath(path)), name);
      out.push({ ...common, type: "l", link: await readlink(path) });
    } else if (found.isFile()) out.push({ ...common, type: "f", data: await readFile(path) });
  };
  await walk(from, at);
  return out;
}
