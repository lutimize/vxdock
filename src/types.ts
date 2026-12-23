import type { DiskId, MachineId, PointId } from "virtax";
import type { Health, ImageConfig } from "./registry.ts";

/** An answer docker shows to the person: a status and one sentence. */
export class Refusal extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface PortBinding { HostIp?: string; HostPort?: string }
export interface Endpoint { Aliases?: string[] | null; IPAMConfig?: { IPv4Address?: string } | null; NetworkID?: string }
export interface Mount { Type: string; Source?: string; Target: string; ReadOnly?: boolean }

export interface ContainerConfig extends ImageConfig {
  Hostname?: string;
  Image: string;
  Tty?: boolean;
  OpenStdin?: boolean;
  StdinOnce?: boolean;
  AttachStdin?: boolean;
  AttachStdout?: boolean;
  AttachStderr?: boolean;
}

export interface HostConfig {
  NetworkMode?: string;
  PortBindings?: Record<string, PortBinding[] | null> | null;
  PublishAllPorts?: boolean;
  RestartPolicy?: { Name?: string; MaximumRetryCount?: number };
  AutoRemove?: boolean;
  Binds?: string[] | null;
  Mounts?: Mount[] | null;
  Memory?: number;
  NanoCpus?: number;
  CpuCount?: number;
  ExtraHosts?: string[] | null;
  Privileged?: boolean;
  Tmpfs?: Record<string, string> | null;
  VolumesFrom?: string[] | null;
  Links?: string[] | null;
  PidMode?: string;
  Devices?: unknown[] | null;
  [other: string]: unknown;
}

/**
 * How the container's own process runs.
 *
 * `service`: it is the machine's command. The cluster keeps its output, how it
 * ended and its restart policy, with or without this daemon.
 * `session`: the machine is held up and the process is a kept exec of it, which
 * is what gives a terminal, an input and the output byte by byte.
 */
export type Mode = "service" | "session";

/** What a container was made with. Never changes. */
export interface Made {
  created: string;
  image: string;
  config: ContainerConfig;
  host: HostConfig;
  mode: Mode;
  /** The disks it brings, by where they are mounted. */
  volumes: { name: string; disk: DiskId; at: string; anonymous: boolean }[];
  /** Files and directories of the daemon's host, copied in at each start. */
  copies: { from: string; at: string }[];
  /** The point it wakes up from, for an image with memory. */
  point?: PointId;
}

export interface Joined { network: string; name: string; aliases: string[]; ip?: string }

/** What changes while it lives. */
export interface Live {
  nets: Joined[];
  ports: { ip: string; host: number; port: number }[];
  started?: string;
  finished?: string;
  code?: number;
  error?: string;
}

export interface Container {
  id: string;
  name: string;
  disk: DiskId;
  machine?: MachineId;
  state: "created" | "running" | "paused" | "exited";
  made: Made;
  live: Live;
}

export interface ImageMade {
  created: string;
  config: ImageConfig;
  digests: string[];
  size: number;
  comment?: string;
  parent?: string;
  /** Set on an image with memory: what its container was. */
  memory?: { mode: Mode; tty: boolean; stdin: boolean; memory: number; cpus: number; nets: number; blocks: { name: string; at: string }[] };
}

export interface Image {
  id: string;
  refs: string[];
  from: { disk: DiskId } | { point: PointId };
  made: ImageMade;
}

export type { Health };
