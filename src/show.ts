// Containers, images, networks and volumes as docker's API writes them.
import { posix } from "node:path";
import type { MachineId, NetState } from "virtax";
import { type Engine, envOf, type Net, type Volume, words } from "./engine.ts";
import type { ImageConfig } from "./registry.ts";
import type { Container, Image } from "./types.ts";

const NEVER = "0001-01-01T00:00:00Z";

/** "3 minutes", as docker says it. */
export function ago(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  const h = Math.round(m / 60);
  if (s < 1) return "Less than a second";
  if (s === 1) return "1 second";
  if (s < 60) return `${s} seconds`;
  if (m === 1) return "About a minute";
  if (m < 60) return `${m} minutes`;
  if (h === 1) return "About an hour";
  if (h < 48) return `${h} hours`;
  if (h < 24 * 14) return `${Math.floor(h / 24)} days`;
  if (h < 24 * 60) return `${Math.floor(h / 24 / 7)} weeks`;
  if (h < 24 * 365 * 2) return `${Math.floor(h / 24 / 30)} months`;
  return `${Math.floor(h / 24 / 365)} years`;
}

export function statusOf(container: Container, health?: string): string {
  const { state, live } = container;
  if (state === "created") return "Created";
  if (state === "exited") return `Exited (${live.code ?? 0}) ${ago(Date.now() - Date.parse(live.finished ?? live.started ?? ""))} ago`;
  const up = `Up ${ago(Date.now() - Date.parse(live.started!))}`;
  if (state === "paused") return `${up} (Paused)`;
  return health === undefined ? up : `${up} (${health === "starting" ? "health: starting" : health})`;
}

const mountsOf = (container: Container) => [
  ...container.made.volumes.map((volume) => ({ Type: "volume", Name: volume.name, Source: volume.disk, Destination: volume.at, Driver: "local", Mode: "z", RW: true, Propagation: "" })),
  ...container.made.copies.map((copy) => ({ Type: "bind", Source: copy.from, Destination: copy.at, Mode: "ro", RW: false, Propagation: "" })),
];

function endpoints(container: Container, nets: Net[], states: NetState[]) {
  return Object.fromEntries(
    container.live.nets.map((joined) => {
      const network = nets.find((each) => each.id === joined.network)?.network;
      const state = states.find((each) => each.network === network?.id);
      const range = network?.range?.split("/");
      const names = [container.name, container.id.slice(0, 12), ...joined.aliases];
      return [joined.name, {
        IPAMConfig: null, Links: null, Aliases: joined.aliases, DNSNames: names, NetworkID: joined.network, EndpointID: state ? joined.network : "",
        Gateway: "", IPAddress: state?.ip ?? "", IPPrefixLen: state && range?.[1] ? Number(range[1]) : 0, MacAddress: state?.mac ?? "",
        IPv6Gateway: "", GlobalIPv6Address: "", GlobalIPv6PrefixLen: 0, DriverOpts: null,
      }];
    }),
  );
}

export async function listed(engine: Engine, containers: Container[]): Promise<object[]> {
  const [images, nets, machines] = await Promise.all([engine.images(), engine.networks(), engine.cluster.machine.list()]);
  const of = new Map(machines.map((machine) => [machine.id as MachineId, machine]));
  return containers.map((container) => {
    const { made, live } = container;
    const image = images.find((each) => each.id === made.image);
    const states = (of.get(container.machine!)?.devices ?? []).filter((device) => device.kind === "net");
    const published = new Set(live.ports.map((each) => each.port));
    const exposed = Object.keys({ ...image?.made.config.ExposedPorts, ...made.config.ExposedPorts });
    return {
      Id: container.id, Names: [`/${container.name}`], Image: made.config.Image, ImageID: made.image,
      Command: words(made.config, image?.made.config ?? {}).join(" "), Created: Math.floor(Date.parse(made.created) / 1000),
      Ports: [
        ...live.ports.map((each) => ({ IP: each.ip, PrivatePort: each.port, PublicPort: each.host, Type: "tcp" })),
        ...(container.state === "running" ? exposed.filter((each) => !published.has(Number.parseInt(each, 10))).map((each) => ({ PrivatePort: Number.parseInt(each, 10), Type: each.split("/")[1] ?? "tcp" })) : []),
      ],
      Labels: { ...image?.made.config.Labels, ...made.config.Labels }, State: container.state,
      Status: statusOf(container, engine.health(container.id)?.Status),
      HostConfig: { NetworkMode: made.host.NetworkMode ?? "default" }, NetworkSettings: { Networks: endpoints(container, nets, states) }, Mounts: mountsOf(container),
    };
  });
}

export async function inspected(engine: Engine, container: Container): Promise<object> {
  const { made, live } = container;
  const [images, nets, machine] = await Promise.all([engine.images(), engine.networks(), container.machine ? engine.machine(container.machine).catch(() => undefined) : undefined]);
  const image: ImageConfig = images.find((each) => each.id === made.image)?.made.config ?? {};
  const argv = words(made.config, image);
  const states = (machine?.devices ?? []).filter((device) => device.kind === "net");
  const ports: Record<string, { HostIp: string; HostPort: string }[] | null> = Object.fromEntries(Object.keys({ ...image.ExposedPorts, ...made.config.ExposedPorts }).map((each) => [each, null]));
  for (const each of live.ports) (ports[`${each.port}/tcp`] ??= []).push({ HostIp: each.ip, HostPort: String(each.host) });
  const networks = endpoints(container, nets, states);
  const health = engine.health(container.id);
  const check = engine.healthOf(container, image);
  return {
    Id: container.id, Created: made.created, Path: argv[0] ?? "", Args: argv.slice(1), Name: `/${container.name}`, Image: made.image,
    State: {
      Status: container.state, Running: container.state === "running" || container.state === "paused", Paused: container.state === "paused",
      Restarting: false, OOMKilled: false, Dead: false, Pid: container.state === "running" ? 1 : 0, ExitCode: live.code ?? 0, Error: live.error ?? "",
      StartedAt: live.started ?? NEVER, FinishedAt: live.finished ?? NEVER, ...(health && container.state === "running" ? { Health: health } : {}),
    },
    ResolvConfPath: "", HostnamePath: "", HostsPath: "", LogPath: "", RestartCount: engine.restarts(container.id), Driver: "virtax", Platform: "linux", MountLabel: "", ProcessLabel: "", AppArmorProfile: "", ExecIDs: null,
    HostConfig: {
      Binds: null, ContainerIDFile: "", LogConfig: { Type: "json-file", Config: {} }, VolumeDriver: "", CapAdd: null, CapDrop: null, Dns: [], DnsOptions: [], DnsSearch: [],
      ExtraHosts: null, GroupAdd: null, IpcMode: "private", Cgroup: "", Links: null, OomScoreAdj: 0, PidMode: "", Privileged: false, PublishAllPorts: false, ReadonlyRootfs: false,
      SecurityOpt: null, UTSMode: "", UsernsMode: "", ShmSize: 0, Runtime: "virtax", Isolation: "", PortBindings: {}, ...made.host, NetworkMode: made.host.NetworkMode ?? "default",
      RestartPolicy: { Name: made.host.RestartPolicy?.Name || "no", MaximumRetryCount: 0 }, Memory: machine?.memory ?? made.host.Memory ?? 0,
    },
    Mounts: mountsOf(container),
    Config: {
      Domainname: "", AttachStdin: false, AttachStdout: false, AttachStderr: false, Tty: false, OpenStdin: false, StdinOnce: false, ...made.config,
      Hostname: made.config.Hostname || container.name, Env: Object.entries(envOf(image.Env, made.config.Env)).map(([key, value]) => `${key}=${value}`),
      Cmd: made.config.Cmd?.length ? made.config.Cmd : made.config.Entrypoint?.length ? null : (image.Cmd ?? null),
      Entrypoint: made.config.Entrypoint?.length ? made.config.Entrypoint : (image.Entrypoint ?? null), WorkingDir: made.config.WorkingDir || image.WorkingDir || "",
      User: made.config.User || image.User || "", ...(image.StopSignal && !made.config.StopSignal ? { StopSignal: image.StopSignal } : {}), Labels: { ...image.Labels, ...made.config.Labels }, ExposedPorts: { ...image.ExposedPorts, ...made.config.ExposedPorts }, ...(check ? { Healthcheck: check } : {}),
    },
    NetworkSettings: { Bridge: "", SandboxID: "", SandboxKey: "", Ports: ports, Networks: networks },
  };
}

export const imageListed = (image: Image, containers: number) => ({
  Id: image.id, ParentId: image.made.parent ?? "", RepoTags: image.refs, RepoDigests: image.made.digests, Created: Math.floor(Date.parse(image.made.created) / 1000),
  Size: image.made.size, SharedSize: -1, Labels: image.made.config.Labels ?? null, Containers: containers,
});

export const imageInspected = (image: Image) => ({
  Id: image.id, RepoTags: image.refs, RepoDigests: image.made.digests, Parent: image.made.parent ?? "", Comment: image.made.comment ?? (image.made.memory ? "holds a running container's memory" : ""),
  Created: image.made.created, Author: "", Architecture: "amd64", Os: "linux", Size: image.made.size, GraphDriver: { Name: "virtax", Data: "disk" in image.from ? { Disk: image.from.disk } : { Point: image.from.point } },
  RootFS: { Type: "layers", Layers: [] }, Metadata: { LastTagTime: image.made.created },
  Config: { Env: null, Cmd: null, Entrypoint: null, WorkingDir: "", User: "", Labels: null, Volumes: null, ...image.made.config },
});

export const networkShown = (net: Net, containers?: Container[]) => ({
  Name: net.name, Id: net.id, Created: net.created, Scope: "local", Driver: "bridge", EnableIPv4: true, EnableIPv6: false,
  IPAM: { Driver: "default", Options: {}, Config: net.network.range ? [{ Subnet: net.network.range }] : [] },
  Internal: net.internal, Attachable: false, Ingress: false, ConfigFrom: { Network: "" }, ConfigOnly: false, Options: {}, Labels: net.labels,
  Containers: Object.fromEntries((containers ?? []).filter((each) => each.state === "running" && each.live.nets.some((joined) => joined.network === net.id)).map((each) => [each.id, { Name: each.name, EndpointID: "", MacAddress: "", IPv4Address: "", IPv6Address: "" }])),
});

export const volumeShown = (volume: Volume) => ({
  Name: volume.name, Driver: "local", Mountpoint: volume.disk, CreatedAt: volume.created, Labels: { ...volume.labels, ...(volume.anonymous ? { "com.docker.volume.anonymous": "" } : {}) }, Scope: "local", Options: null,
});

export type Filters = Record<string, string[]>;
/** docker's filters come as {"label":["a=b"]}, and from older clients as {"label":{"a=b":true}}. */
export function filtersOf(text: string | null): Filters {
  if (!text) return {};
  return Object.fromEntries(Object.entries(JSON.parse(text) as Record<string, string[] | Record<string, boolean>>).map(([key, value]) => [key, Array.isArray(value) ? value : Object.keys(value)]));
}
export function labelled(labels: Record<string, string> | null | undefined, asked: string[] | undefined): boolean {
  return (asked ?? []).every((each) => {
    const at = each.indexOf("=");
    return at < 0 ? labels?.[each] !== undefined : labels?.[each.slice(0, at)] === each.slice(at + 1);
  });
}
/** A name filter is an expression in docker, and matches anywhere. */
export function named(name: string, asked: string[] | undefined): boolean {
  return !asked?.length || asked.some((each) => { try { return new RegExp(each).test(name) || new RegExp(each).test(`/${name}`); } catch { return name.includes(each); } });
}

/** The entry docker says a path of a container is, in a header. */
export const pathStat = (path: string, found: { size: number; mode: number; modified: Date; isDir: boolean; isSymlink: boolean; symlink: string | null }) =>
  Buffer.from(JSON.stringify({
    name: posix.basename(path) || "/", size: found.size,
    mode: ((found.mode & 0o777) | (found.isDir ? 0x80000000 : 0) | (found.isSymlink ? 0x08000000 : 0)) >>> 0,
    mtime: found.modified.toISOString(), linkTarget: found.symlink ?? "",
  })).toString("base64");
