// The real docker CLI, Compose and Testcontainers against vxdock on a real
// cluster. Needs VIRTAX_API, VIRTAX_API_KEY, docker (the CLI alone) and its
// compose plugin. Run with `npm run test:e2e`.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "vxdock-"));
const socket = join(dir, "vxdock.sock");
process.env["DOCKER_HOST"] = `unix://${socket}`;
process.env["TESTCONTAINERS_RYUK_DISABLED"] = "true";
process.env["DOCKER_CONFIG"] ??= join(process.env["HOME"]!, ".docker");
const BUSY = "busybox:1.37";
const run = `e2e${process.pid}`;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

let daemon: ChildProcess;
async function open(): Promise<void> {
  daemon = spawn(process.execPath, [join(import.meta.dirname, "../src/main.ts"), "--host", `unix://${socket}`], { stdio: ["ignore", "ignore", "inherit"] });
  for (let n = 0; n < 300; n++) {
    if (await new Promise((done) => { const probe = net.connect(socket, () => { probe.destroy(); done(true); }).on("error", () => done(false)); })) return;
    await sleep(100);
  }
  throw new Error("the daemon did not open");
}
const gone = () => new Promise((done) => daemon.once("exit", done));

interface Said { code: number; out: string; err: string }
function sh(command: string, args: string[], input?: string): Promise<Said> {
  return new Promise((done, no) => {
    const child = spawn(command, args, { cwd: dir, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (bytes) => (out += bytes));
    child.stderr.on("data", (bytes) => (err += bytes));
    const late = setTimeout(() => { child.kill("SIGKILL"); no(new Error(`${command} ${args.join(" ")} did not end\n${out}\n${err}`)); }, 90_000);
    child.on("error", no).on("close", (code) => { clearTimeout(late); done({ code: code ?? -1, out, err }); });
    child.stdin.on("error", () => undefined).end(input);
  });
}
const docker = (...args: string[]) => sh("docker", args);
/** Runs docker and gives what it printed; anything but success is a failure. */
async function ok(...args: string[]): Promise<string> {
  const said = await docker(...args);
  assert.equal(said.code, 0, `docker ${args.join(" ")}: ${said.err}${said.out}`);
  return said.out.trim();
}
async function until(what: string, is: () => Promise<boolean>, seconds = 30): Promise<void> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(150)) if (await is()) return;
  assert.fail(`never: ${what}`);
}
const named = (name: string) => `${run}-${name}`;
const logs = async (name: string, ...more: string[]) => { const said = await docker("logs", ...more, name); return said.out + said.err; };

before(async () => {
  await open();
  await ok("pull", "-q", BUSY);
});
afterEach(async () => {
  const left = await ok("ps", "-aq", "--filter", `name=${run}`);
  if (left) await ok("rm", "-f", "-v", ...left.split("\n"));
});
after(async () => {
  daemon.kill("SIGTERM");
  await gone();
  rmSync(dir, { recursive: true, force: true });
});

test("run: every byte, both streams, the exit code", async () => {
  const said = await docker("run", "--rm", BUSY, "sh", "-c", "printf 'no newline'; printf 'x\\ny' >&2; exit 7");
  assert.deepEqual(said, { code: 7, out: "no newline", err: "x\ny" });
  const bytes = await docker("run", "--rm", BUSY, "sh", "-c", "head -c 300000 /dev/zero | tr '\\0' 'a' | wc -c; head -c 300000 /dev/zero | tr '\\0' 'b'");
  assert.equal(bytes.out.length, "300000\n".length + 300_000);
  const missing = await docker("run", "--rm", BUSY, "no-such-command");
  assert.equal(missing.code, 127);
  assert.match(missing.err, /executable file not found/);
  assert.equal(await ok("ps", "-aq", "--filter", `ancestor=${BUSY}`), "");
});

test("run -i: what is piped in reaches the command, and its end does", async () => {
  assert.equal((await sh("docker", ["run", "--rm", "-i", BUSY, "sort"], "b\nc\na\n")).out, "a\nb\nc\n");
});

test("run -it: a terminal of the size asked for", async () => {
  const said = await sh("script", ["-qec", `stty rows 33 cols 101; docker run --rm -it ${BUSY} sh -c 'tty; stty size'`, "/dev/null"]);
  assert.match(said.out, /\/dev\/pts\/\d+\s+33 101/);
});

test("each container has a kernel of its own", async () => {
  const [a, b] = await Promise.all([1, 2].map(() => ok("run", "--rm", BUSY, "cat", "/proc/sys/kernel/random/boot_id")));
  assert.match(a!, /^[0-9a-f-]{36}$/);
  assert.notEqual(a, b);
});

test("a service: published port, logs, exec, inspect, and a clean stop", async () => {
  const web = named("web");
  await ok("run", "-d", "--name", web, "-p", "80", "-e", "WHO=vxdock", "nginx:alpine");
  const at = `http://${await ok("port", web, "80")}`;
  await until("nginx answers", async () => (await fetch(at).catch(() => undefined))?.status === 200);
  await until("the request is in the log", async () => /"GET \/ HTTP\/1.1" 200/.test(await logs(web)));
  assert.equal((await logs(web, "--tail", "1")).trim().split("\n").length, 1);
  assert.equal(await ok("exec", web, "sh", "-c", "echo $WHO $(id -un)"), "vxdock root");
  assert.equal(await ok("exec", "-u", "nginx", "-w", "/etc/nginx", "-e", "A=b", web, "sh", "-c", "echo $A $(id -un) $PWD"), "b nginx /etc/nginx");
  assert.equal((await docker("exec", web, "sh", "-c", "exit 9")).code, 9);
  assert.equal((await sh("docker", ["exec", "-i", web, "cat"], "through")).out, "through");
  assert.equal(await ok("inspect", "-f", "{{.State.Running}} {{.Config.StopSignal}}", web), "true SIGQUIT");
  // 40 requests at once, each with a body, all of them whole.
  const bodies = await Promise.all(Array.from({ length: 40 }, () => fetch(at).then((answer) => answer.text())));
  assert.ok(bodies.every((body) => body === bodies[0] && body.includes("Welcome to nginx")));
  await ok("stop", web);
  assert.equal(await ok("inspect", "-f", "{{.State.Status}} {{.State.ExitCode}}", web), "exited 0");
  await assert.rejects(fetch(at));
  assert.match(await logs(web), /gracefully shutting down/);
});

test("stop: TERM first, KILL when that is ignored; and start again", async () => {
  const [good, deaf] = [named("good"), named("deaf")];
  await ok("run", "-d", "--name", good, BUSY, "sh", "-c", "trap 'echo bye; exit 5' TERM; echo up; while :; do sleep 0.1; done");
  await ok("run", "-d", "--name", deaf, BUSY, "sh", "-c", "trap '' TERM; echo up; while :; do sleep 0.1; done");
  await until("both are up", async () => (await logs(good)).includes("up") && (await logs(deaf)).includes("up"));
  await ok("stop", "-t", "1", good, deaf);
  assert.equal(await ok("inspect", "-f", "{{.State.ExitCode}}", good), "5");
  assert.equal(await ok("inspect", "-f", "{{.State.ExitCode}}", deaf), "137");
  await ok("start", good);
  assert.equal(await ok("inspect", "-f", "{{.State.Status}}", good), "running");
  await until("the second run is logged after the first", async () => /up\nbye\nup/.test(await logs(good)));
});

test("cp: into a container before it starts, out of one that ended, with owners and links", async () => {
  const [from, name] = [join(dir, "in"), named("cp")];
  await mkdir(join(from, "sub"), { recursive: true });
  writeFileSync(join(from, "sub", "run.sh"), "#!/bin/sh\ncat /tmp/in/sub/data\nchown 70:71 /tmp/in/sub/data\ncp -a /tmp/in /kept\n", { mode: 0o755 });
  writeFileSync(join(from, "sub", "data"), "한글 data\n");
  symlinkSync("data", join(from, "sub", "link"));
  await ok("create", "--name", name, BUSY, "/tmp/in/sub/run.sh");
  await ok("cp", from, `${name}:/tmp/in`);
  assert.equal(await ok("inspect", "-f", "{{.State.Status}}", name), "created");
  await ok("start", name);
  assert.equal(await ok("wait", name), "0");
  assert.equal(await logs(name), "한글 data\n");
  await ok("cp", `${name}:/kept`, join(dir, "out"));
  assert.equal(readFileSync(join(dir, "out/sub/link"), "utf8"), "한글 data\n");
  const listing = await sh("sh", ["-c", `docker cp ${name}:/kept/sub - | tar tvf - --numeric-owner`]);
  assert.match(listing.out, /-rw-r[w-]-r-- 70\/71 .* sub\/data/);
  assert.match(listing.out, /link -> data/);
  const missing = await docker("cp", `${name}:/nope`, dir);
  assert.match(missing.err, /Could not find the file/);
});

test("an image of one file: no users, no shell, no tar", async () => {
  const [name, copy] = [named("bare"), join(dir, "hello")];
  await ok("pull", "-q", "hello-world");
  await ok("create", "--name", name, "--label", run, "hello-world");
  await ok("cp", `${name}:/hello`, copy);
  await ok("cp", copy, `${name}:/hello2`);
  assert.match(await ok("start", "-a", name), /Hello from Docker!/);
  await ok("cp", `${name}:/hello2`, `${copy}2`);
  assert.ok(readFileSync(copy).length > 0 && readFileSync(copy).equals(readFileSync(`${copy}2`)));
  assert.equal((await ok("ps", "-aq", "--filter", `name=${name}`)).split("\n").length, 1);
  await ok("system", "prune", "-f", "--filter", `label=${run}`);
  assert.equal(await ok("ps", "-aq", "--filter", `name=${name}`), "");
});

test("a start that fails leaves nothing running", async () => {
  const name = named("nobody");
  assert.match((await docker("run", "--name", name, "-u", "nobody-has-this-name", BUSY, "true")).err, /no such user/);
  assert.match(await ok("inspect", "-f", "{{.State.Status}} {{.State.ExitCode}}", name), /^(created|exited) 128$/);
  await ok("rm", name);
});

test("cp and exec carry megabytes, and all of them", async () => {
  const [name, bytes] = [named("big"), randomBytes(24_000_000)];
  const sum = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(join(dir, "big"), bytes);
  await ok("run", "-d", "--name", name, BUSY, "sleep", "60");
  await ok("cp", join(dir, "big"), `${name}:/root/big`);
  assert.equal(await ok("exec", name, "sha256sum", "/root/big"), `${sum}  /root/big`);
  await ok("cp", `${name}:/root/big`, join(dir, "back"));
  assert.ok(readFileSync(join(dir, "back")).equals(bytes));
  const piped = await sh("sh", ["-c", `docker exec -i ${name} sha256sum < big`]);
  assert.equal(piped.out, `${sum}  -\n`);
  // Input that ends early must not pass for a copy.
  const cut = await sh("docker", ["exec", "-i", name, "/.vxdock/vxinit", "unpack"], "short");
  assert.notEqual(cut.code, 0);
  assert.notEqual((await sh("docker", ["exec", "-i", name, "/.vxdock/vxinit", "unpack"])).code, 0);
});

test("a read-only bind is copied in, a writable one is refused", async () => {
  writeFileSync(join(dir, "conf"), "from the host\n");
  assert.equal(await ok("run", "--rm", "-v", `${join(dir, "conf")}:/etc/conf:ro`, BUSY, "cat", "/etc/conf"), "from the host");
  assert.match((await docker("run", "--rm", "-v", `${dir}:/x`, BUSY, "true")).err, /cannot write into this host's files/);
});

test("volumes: kept between containers, in one at a time", async () => {
  const [volume, a] = [named("vol"), named("a")];
  await ok("volume", "create", "--label", "k=v", volume);
  assert.equal(await ok("run", "--rm", "-v", `${volume}:/data`, BUSY, "sh", "-c", "ls -A /data; echo kept > /data/f; ls /data"), "f");
  await ok("run", "-d", "--name", a, "-v", `${volume}:/data`, BUSY, "sleep", "60");
  assert.equal(await ok("exec", a, "cat", "/data/f"), "kept");
  assert.match((await docker("run", "--rm", "-v", `${volume}:/data`, BUSY, "true")).err, /in use/);
  assert.match((await docker("volume", "rm", volume)).err, /in use/);
  await ok("rm", "-f", a);
  assert.equal(await ok("volume", "ls", "-q", "--filter", "label=k=v"), volume);
  await ok("volume", "rm", volume);
});

test("networks: names, aliases, and one with no way out", async () => {
  const [net_, server] = [named("net"), named("server")];
  await ok("network", "create", "--internal", net_);
  await ok("run", "-d", "--name", server, "--network", net_, "--network-alias", "files", BUSY, "sh", "-c", "echo found > /www.txt; httpd -f -p 80 -h /");
  for (const name of [server, "files"]) await until(name, async () => (await docker("run", "--rm", "--network", net_, BUSY, "wget", "-qO-", "-T", "3", `http://${name}/www.txt`)).out === "found\n");
  assert.notEqual((await docker("run", "--rm", "--network", net_, BUSY, "wget", "-qO-", "-T", "3", "http://1.1.1.1/")).code, 0);
  assert.match((await docker("network", "rm", net_)).err, /active endpoints/);
  await ok("rm", "-f", server);
  await ok("network", "rm", net_);
});

test("the daemon is killed: containers, ports, output and exit codes are not lost", async () => {
  const [lives, ends, shell] = [named("lives"), named("ends"), named("shell")];
  await ok("run", "-d", "--name", lives, "-p", "80", BUSY, "sh", "-c", "echo started; echo alive > /i; httpd -f -p 80 -h /");
  const at = await ok("port", lives, "80");
  await ok("run", "-d", "--name", ends, BUSY, "sh", "-c", "sleep 3; exit 42");
  await ok("run", "-dit", "--name", shell, BUSY, "sh");
  daemon.kill("SIGKILL");
  await gone();
  await sleep(9000);
  await open();
  assert.equal(await ok("port", lives, "80"), at);
  assert.equal(await (await fetch(`http://${at}/i`)).text(), "alive\n");
  assert.match(await logs(lives), /started/);
  assert.equal(await ok("inspect", "-f", "{{.State.Status}} {{.State.ExitCode}}", ends), "exited 42");
  const said = await sh("script", ["-qec", `docker attach ${shell}`, "/dev/null"], "echo $((40+2)); exit 3\n");
  assert.match(said.out, /42/);
  assert.equal(await ok("inspect", "-f", "{{.State.ExitCode}}", shell), "3");
});

test("commit of a running container keeps its memory: the forks go on from there, apart", async () => {
  const [origin, image] = [named("origin"), `${run}/warm:1`];
  // The number is in the shell's memory and in no file.
  await ok("run", "-d", "--name", origin, "-p", "80", BUSY, "sh", "-c",
    "n=$(head -c 8 /dev/urandom | od -An -tx1 | tr -d ' '); i=0; echo secret $n; while :; do i=$((i+1)); echo $n $i $(hostname) > /i.new; mv /i.new /i; [ $i = 20 ] && echo twenty; sleep 0.1; done & exec httpd -f -p 80 -h /");
  const read = async (name: string) => (await ok("exec", name, "cat", "/i")).split(" ");
  await until("it counts", async () => Number((await read(origin).catch(() => []))[1]) > 20);
  await ok("commit", origin, image);
  const forks = [1, 2, 3].map((n) => named(`fork${n}`));
  await Promise.all(forks.map((name) => ok("run", "-d", "--name", name, "-p", "80", image)));
  const [secret, count] = await read(origin);
  for (const name of forks) {
    const [has, at] = await read(name);
    assert.equal(has, secret);
    assert.ok(Number(at) > 20, "it goes on, and does not begin again");
    assert.match(await (await fetch(`http://${await ok("port", name, "80")}/i`)).text(), new RegExp(`^${secret} `));
  }
  await ok("exec", forks[0]!, "sh", "-c", "echo changed > /mark");
  assert.notEqual((await docker("exec", forks[1]!, "cat", "/mark")).code, 0);
  assert.notEqual((await docker("exec", origin, "cat", "/mark")).code, 0);
  assert.ok(Number((await read(origin))[1]) > Number(count), "the one it was made of runs on");
  for (const change of [["echo", "x"], []]) {
    const said = await docker("run", "--rm", ...(change.length ? [] : ["-e", "A=b"]), image, ...change);
    assert.match(said.err, /holds the memory of a running container/);
  }
  await ok("rm", "-f", origin, ...forks);
  await ok("rmi", image);
});

test("commit of a shell in use: the fork is the same shell", async () => {
  const [shell, image] = [named("shell"), `${run}/shell`];
  await ok("run", "-dit", "--name", shell, BUSY, "sh");
  await sh("script", ["-qec", `docker attach --detach-keys=ctrl-x ${shell}`, "/dev/null"], "x=remembered; cd /etc\n\u0018");
  await ok("commit", shell, image);
  const said = await sh("script", ["-qec", `docker run --rm -it ${image}`, "/dev/null"], "echo [$x $PWD]\nexit 4\n");
  assert.match(said.out, /\[remembered \/etc\]/);
  assert.equal(said.code, 4);
  await ok("rm", "-f", shell);
  await ok("rmi", image);
});

test("commit of an ended container is its disk, and takes changes", async () => {
  const [name, image] = [named("cold"), `${run}/cold`];
  await ok("run", "--name", name, BUSY, "sh", "-c", "echo made > /f");
  await ok("commit", "-c", 'CMD ["cat","/f"]', "-c", "ENV A=b", name, image);
  assert.equal(await ok("run", "--rm", image), "made");
  assert.equal(await ok("run", "--rm", image, "sh", "-c", "echo $A"), "b");
  await ok("rm", name);
  await ok("rmi", image);
});

test("restart policy: the cluster starts it again, and stop ends that", async () => {
  const name = named("again");
  await ok("run", "-d", "--name", name, "--restart", "on-failure", BUSY, "sh", "-c", "echo run; sleep 0.3; [ -e /twice ] && exit 0; [ -e /once ] && touch /twice; touch /once; exit 1");
  await until("it succeeds at the third", async () => (await ok("inspect", "-f", "{{.State.Status}} {{.State.ExitCode}}", name)) === "exited 0");
  assert.equal(await logs(name), "run\n".repeat(3));
});

test("health checks", async () => {
  const name = named("health");
  await ok("run", "-d", "--name", name, "--health-cmd", "test -e /ok", "--health-interval", "300ms", "--health-retries", "2", BUSY, "sleep", "60");
  const is = (status: string) => until(status, async () => (await ok("inspect", "-f", "{{.State.Health.Status}}", name)) === status);
  await is("unhealthy");
  await ok("exec", name, "touch", "/ok");
  await is("healthy");
  assert.match(await ok("ps", "--filter", `name=${name}`, "--format", "{{.Status}}"), /\(healthy\)/);
});

test("pause, rename, ps, events, and names that are taken", async () => {
  const [a, b] = [named("a"), named("b")];
  const events = spawn("docker", ["events", "--filter", "type=container", "--format", "{{.Action}} {{.Actor.Attributes.name}}"], { stdio: ["ignore", "pipe", "inherit"] });
  let seen = "";
  events.stdout.on("data", (bytes) => (seen += bytes));
  await sleep(500);
  await ok("run", "-d", "--name", a, "--label", "e2e=1", BUSY, "sleep", "60");
  await ok("pause", a);
  assert.match(await ok("ps", "--filter", "label=e2e=1", "--format", "{{.Status}}"), /Paused/);
  assert.match((await docker("exec", a, "true")).err, /paused/);
  await ok("unpause", a);
  await ok("exec", a, "true");
  assert.match((await docker("run", "--name", a, BUSY, "true")).err, /already in use/);
  await ok("rename", a, b);
  assert.match(await ok("top", b), /sleep 60/);
  await ok("kill", b);
  assert.equal(await ok("inspect", "-f", "{{.State.ExitCode}}", b), "137");
  await ok("rm", b);
  await until("the events", async () => ["create", "start", "pause", "unpause", "kill", "die", "destroy"].every((action) => seen.includes(`${action} ${run}`)));
  events.kill();
});

test("what cannot be is said, not pretended", async () => {
  const says = async (pattern: RegExp, ...args: string[]) => { const said = await docker(...args); assert.notEqual(said.code, 0, args.join(" ")); assert.match(said.err, pattern); };
  await says(/machine of its own/, "run", "--rm", "--network", "host", BUSY, "true");
  await says(/only TCP/, "run", "--rm", "-p", "53/udp", BUSY, "true");
  const taken = net.createServer().listen(0, "127.0.0.1");
  await new Promise((done) => taken.once("listening", done));
  await says(/address already in use/, "run", "--rm", "-p", `${(taken.address() as net.AddressInfo).port}:80`, BUSY, "true");
  taken.close();
  await says(/No such image|not exist/, "run", "--rm", `${run}-no-such-image`, "true");
  await says(/No such container/, "start", "nope");
  assert.equal(await ok("ps", "-aq", "--filter", `name=${run}`), "");
});

test("compose: services that find each other, wait for health, and keep a volume", async () => {
  const project = named("compose");
  writeFileSync(join(dir, "compose.yaml"), `
services:
  store:
    image: redis:8-alpine
    command: redis-server --appendonly yes
    volumes: [data:/data]
    healthcheck: { test: ["CMD", "redis-cli", "ping"], interval: 500ms, retries: 40 }
  web:
    image: nginx:alpine
    depends_on: { store: { condition: service_healthy } }
    ports: ["80"]
    environment: { GREETING: from compose }
volumes: { data: {} }
`);
  const compose = (...args: string[]) => ok("compose", "-p", project, ...args);
  await compose("up", "-d", "--wait");
  assert.match(await compose("ps", "--format", "{{.Service}} {{.State}} {{.Health}}"), /store running healthy/);
  assert.match(await compose("exec", "-T", "web", "sh", "-c", "echo $GREETING; nc -zw3 store 6379 && echo reached"), /from compose\nreached/);
  assert.equal((await fetch(`http://${await compose("port", "web", "80")}`)).status, 200);
  await compose("exec", "-T", "store", "redis-cli", "set", "k", "kept");
  await compose("down");
  await compose("up", "-d", "--wait", "store");
  assert.equal(await compose("exec", "-T", "store", "redis-cli", "get", "k"), "kept");
  await compose("down", "-v");
  assert.equal(await ok("volume", "ls", "-q", "--filter", `name=${project}`), "");
  assert.equal(await ok("network", "ls", "-q", "--filter", `name=${project}`), "");
});

test("Testcontainers, unchanged", async () => {
  const { GenericContainer, Network, Wait } = await import("testcontainers");
  const network = await new Network().start();
  const container = await new GenericContainer("postgres:17-alpine")
    .withName(named("tc")).withNetwork(network).withNetworkAliases("db").withEnvironment({ POSTGRES_PASSWORD: "pw" })
    .withCopyContentToContainer([{ content: "create table t as select 41 + 1 as n;", target: "/docker-entrypoint-initdb.d/init.sql" }])
    .withExposedPorts(5432).withWaitStrategy(Wait.forLogMessage(/ready to accept connections/, 2)).start();
  const said = await container.exec(["psql", "-U", "postgres", "-tAc", "select n from t"]);
  assert.deepEqual([said.exitCode, said.output.trim()], [0, "42"]);
  await new Promise((done, no) => net.connect(container.getMappedPort(5432), container.getHost(), () => done(undefined)).on("error", no));
  await container.stop();
  await network.stop();
});
