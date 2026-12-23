#!/usr/bin/env node
import { chmodSync, existsSync, rmSync } from "node:fs";
import net from "node:net";
import { parseArgs } from "node:util";
import { connect } from "virtax";
import { serve } from "./api.ts";
import { Engine } from "./engine.ts";

const HELP = `vxdock: the Docker Engine API on virtax

  vxdock [--host unix:///run/vxdock.sock] [--publish-on 127.0.0.1]

  --host        where to listen: unix://PATH, or tcp://127.0.0.1:PORT
  --publish-on  the address of published ports that name none (docker's is 0.0.0.0)

The cluster is the one VIRTAX_API and VIRTAX_API_KEY name.
Then: export DOCKER_HOST=unix:///run/vxdock.sock`;

const { values } = parseArgs({ options: { host: { type: "string", default: "unix:///run/vxdock.sock" }, "publish-on": { type: "string", default: "127.0.0.1" }, help: { type: "boolean", short: "h" } } });
if (values.help) {
  console.log(HELP);
  process.exit(0);
}
const log = (line: string) => console.error(`${new Date().toISOString()} ${line}`);
const fail = (why: string): never => { console.error(`vxdock: ${why}`); process.exit(1); };

const engine = new Engine(await connect(), { publishOn: values["publish-on"], log });
const server = serve(engine);
server.on("error", (error) => fail(error.message));

const at = new URL(values.host);
const ready = () => log(`listening on ${values.host}`);
await engine.open();
if (at.protocol === "unix:") {
  const path = at.pathname;
  // A socket nobody answers on is what a daemon that was killed left behind.
  if (existsSync(path)) {
    const answered = await new Promise<boolean>((done) => { const probe = net.connect(path, () => { probe.destroy(); done(true); }).on("error", () => done(false)); });
    if (answered) fail(`another daemon listens on ${path}`);
    rmSync(path);
  }
  server.listen(path, () => { chmodSync(path, 0o660); ready(); });
} else if (at.protocol === "tcp:") {
  // Whoever reaches this API has the cluster, and it asks nobody who they are.
  if (!["127.0.0.1", "localhost", "[::1]"].includes(at.hostname)) fail("the API has no login of its own, so it listens only on this host: use ssh or unix://");
  server.listen(Number(at.port || 2375), at.hostname.replace(/[[\]]/g, ""), ready);
} else fail(`--host is unix://PATH or tcp://127.0.0.1:PORT, not ${values.host}`);

for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    // The containers go on: they are the cluster's.
    server.close();
    server.closeAllConnections();
    void engine.close().finally(() => process.exit(0));
  });
