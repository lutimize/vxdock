# vxdock

**The Docker Engine API on [virtax](https://virtax.dev).** Point the ordinary `docker` CLI, Compose or Testcontainers at it, and every container becomes a virtax microVM with a kernel of its own. `docker commit` of a running container keeps its memory, and `docker run` of that image goes on from that moment instead of starting.

```console
$ export DOCKER_HOST=unix:///tmp/vxdock.sock
$ docker run -d --name origin -e POSTGRES_PASSWORD=pw postgres:17-alpine
$ docker exec origin psql -U postgres -c 'create table orders as ...'
$ docker commit origin warm             # the running machine, memory and disk
$ docker run -d --name fork1 warm       # no startup: the same server process goes on
$ docker run -d --name fork2 warm       # and again, sharing nothing with the first
```

No client is changed. There is no build step and one runtime dependency, the `virtax` SDK.

## Run it

You need Node 22.18 or later, a docker CLI (its daemon is not used), and a virtax cluster of x86-64 hosts.

```sh
npm ci
export VIRTAX_API=... VIRTAX_API_KEY=...
node src/main.ts --host unix:///tmp/vxdock.sock
```

No cluster yet? `bash scripts/single-node.sh` installs a single-node one on a Linux host you can throw away (x86-64, `/dev/kvm`, kernel 6.17 or later).

The API has no login of its own, as docker's has none, so vxdock listens only on a unix socket or on 127.0.0.1. Published ports are opened on the host where vxdock runs, on 127.0.0.1 unless the request or `--publish-on` says otherwise.

## How it uses virtax

| docker | virtax |
| --- | --- |
| image | the cluster's disk of an OCI image, by digest |
| container | a machine on its own fork of that disk |
| `commit` of a running container | a point: disk and memory, taken together |
| `run` of such an image | a machine resumed from the point, on a new fork |
| named volume | a disk of its own, attached to one machine at a time |
| network, alias | a virtax network and its DNS names; `--internal` has no way out |
| published port | a listener here, tunnelled through the cluster's API into the machine |
| `exec`, `attach`, `cp`, health checks | execs in the machine |

**All state is in the cluster.** What docker needs to know about a container, image or volume is deflated into labels on the disk or point it belongs to (`src/labels.ts`). The daemon has no database. Kill it with `-9` and start it again: containers have gone on running, the same ports are opened, terminals can be attached to again, and what ended meanwhile has its exit code.

**A container runs in one of two ways** (`modeOf` in `src/engine.ts`). A detached one is the machine's own command, so the cluster keeps it going and applies its restart policy with no daemon present. One with a terminal, piped input or an attached client is a *kept exec* under a machine that only holds still: its output is byte for byte, its input stays open, and it can be joined again by a new daemon or in a fork. That is how `docker commit` of a shell gives an image in which the same shell, variables and all, answers.

**A small helper runs in each machine** (`guest/vxinit.c`: no libc, one static file of about 5 KB). It is what docker's `--init` is: it passes signals on, reaps orphans, and writes down how the command ended, because the cluster did not report that to us. It also packs and unpacks files for `docker cp`, so that works in images with no `tar` and no shell, and it holds a new machine back until the files that were copied into it, and its read-only binds, are in place.

**What cannot be done is refused, not pretended.** A writable bind mount, `--network host`, a UDP port, a changed command for an image that holds memory: each answers with an error that says why.

## Limits

- `docker build` and `push` are not there. Images are pulled from registries, or committed.
- Bind mounts must be read-only and are copied in when the container starts. A machine cannot write into the host's files.
- A volume is a disk, in one running container at a time. A `VOLUME` of an image that nothing is mounted on stays on the container's own disk.
- TCP ports only, and a server sees the connection come from inside its machine, not the client's address.
- A detached container's log is kept by lines, and cut at 16 KiB a line. What it logged in the last moments before it stopped is lost if no daemon ran then.
- An image with memory wakes with the command, variables, user and memory size it had, and on as many networks.
- Nothing can be copied into a container that has ended; out of it, yes.
- A container run in the foreground can be sent HUP, INT, TERM and KILL only.
- Forks of one memory image wake with the same memory, so also with the same keys and random state in it.
- Testcontainers needs `TESTCONTAINERS_RYUK_DISABLED=true`: its cleaner, Ryuk, wants the docker socket mounted into a container.
- Files copied with `docker cp` into a container pass through the daemon's memory.
- Container names with an underscore work, but DNS does not resolve them.
- The exit code is not known for a container run with `--init=false`.
- A container has 512 MiB of memory unless `--memory` says otherwise.
- One daemon for a cluster: two at once would both serve the same containers.
- `linux/amd64` only.

## Tests

```sh
npm test            # 15 tests of the parts: tar, labels, references, options
npm run test:e2e    # 23 tests of the whole, through the real clients, on a real cluster
```

The end-to-end tests run the docker CLI, Compose and Testcontainers for Node against a vxdock they start, and look at what comes out: bytes, exit codes, terminal sizes, checksums of copied files, a daemon killed with `-9`, a counter in a shell's memory that goes on in three forks.

**What was tested where.** All 23 passed on 23 December 2026 with docker CLI 29.10.2, Compose 5.8.1, Testcontainers 11.14.0 (Ryuk off) and Node 24.24, on a single-node virtax 0.1.18 in an Ubuntu 26.04 VM (kernel 7.0, 4 CPUs, 8 GB) under QEMU on a Windows 11 desktop. The microVMs were therefore nested, and slower than on a server of their own. It was not tested on bare metal, on a cluster of several nodes, or on arm64. The workflow in `.github/workflows` has a job that installs virtax on a hosted runner and runs the same tests; [all of them passed there too, with virtax 0.1.19,](https://github.com/lutimize/vxdock/actions/runs/51309306176) on the same day.

Times in two recordings of `demo/demo.sh`, seen from the docker CLI on that nested VM: `docker commit` of a running Postgres with 300,000 rows took 0.6 s and 2.6 s, and `docker run -d` of that image 0.3 to 0.4 s, six times. This is not a benchmark.

## What is new

Everything in this repository was written during the hackathon, on 23 December 2026. It builds on the `virtax` SDK and on no earlier code.

## Files

`src/main.ts` the command, `src/api.ts` the HTTP routes and hijacked streams, `src/engine.ts` containers, images, networks and volumes on the cluster, `src/show.ts` the JSON docker expects, `src/guest.ts` and `guest/` what runs in the machine, `src/registry.ts`, `src/tar.ts`, `src/labels.ts`, `src/hub.ts` the parts, `demo/` the session in the video.

MIT licence.
