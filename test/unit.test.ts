// What can be checked without a cluster. Run with `npm test`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { statusFor } from "../src/api.ts";
import { change, dnsName, envOf, modeOf, parseBind, signalNumber, under, words } from "../src/engine.ts";
import { endingIn } from "../src/guest.ts";
import { framed, Hub, lastLines } from "../src/hub.ts";
import { LABELS, pack, TooLarge, unpack, VALUE, within } from "../src/labels.ts";
import { familiar, parse } from "../src/registry.ts";
import { ago, filtersOf, labelled, named } from "../src/show.ts";
import { type Entry, frames, framesToTar, readTar, writeTar } from "../src/tar.ts";

const entry = (over: Partial<Entry>): Entry => ({ type: "f", name: "a", link: "", mode: 0o644, uid: 0, gid: 0, mtime: 1_700_000_000, data: Buffer.alloc(0), ...over });
const said = (text: string) => ({ at: new Date(0), stream: 1 as const, bytes: Buffer.from(text) });

test("a value larger than a label is spread over labels and read back", () => {
  const value = { text: randomBytes(3000).toString("base64"), 한글: "값" };
  const labels = pack("k", value);
  assert.ok(Object.keys(labels).length > 1);
  assert.ok(Object.values(labels).every((each) => each.length <= VALUE));
  assert.deepEqual(unpack({ ...labels, other: "x" }, "k"), value);
  assert.equal(unpack({}, "k"), undefined);
});

test("more labels than virtax takes are refused, not cut", () => {
  assert.throws(() => within(Object.fromEntries(Array.from({ length: LABELS + 1 }, (_, n) => [`l${n}`, ""]))), TooLarge);
});

test("tar: what is written is read, with names ustar cannot hold", () => {
  const entries = [
    entry({ type: "d", name: "d", mode: 0o755 }), entry({ name: `d/${"n".repeat(200)}`, data: Buffer.from("long") }), entry({ name: "빈 파일" }),
    entry({ type: "l", name: "link", link: "t".repeat(150) }), entry({ type: "h", name: "hard", link: "d" }), entry({ name: "owned", uid: 70, gid: 5_000_000, data: Buffer.alloc(513, 7) }),
  ];
  assert.deepEqual(readTar(writeTar(entries)).map((each) => ({ ...each, name: each.name.replace(/\/$/, "") })), entries);
});

test("tar: what is damaged is refused", () => {
  const tar = writeTar([entry({ data: Buffer.alloc(2000, 1) })]);
  assert.throws(() => readTar(tar.subarray(0, 1024)), /cut short/);
  const broken = Buffer.from(tar);
  broken[0] = 0x7a;
  assert.throws(() => readTar(broken), /not a tar/);
});

test("the machine's entries become tar however they are cut", async () => {
  const entries = [entry({ type: "d", name: "d", mode: 0o755 }), entry({ name: "d/f", data: Buffer.alloc(1500, 65) }), entry({ type: "l", name: "d/l", link: "f" })];
  const wire = frames(entries).subarray(0, -40);
  for (const step of [1, 7, 41, 512, 1 << 20]) {
    const parts = async function* () { for (let at = 0; at < wire.length; at += step) yield wire.subarray(at, at + step); };
    assert.deepEqual(Buffer.concat(await Array.fromAsync(framesToTar(parts()))), writeTar(entries), `cut every ${step}`);
  }
  await assert.rejects(Array.fromAsync(framesToTar((async function* () { yield wire.subarray(0, 100); })())), /cut short/);
});

test("an archive cannot name a path above where it is put", () => {
  const got = under("/data", [entry({ name: "../../etc/passwd" }), entry({ name: "./" }), entry({ name: "/abs" }), entry({ type: "h", name: "h", link: "../x" })]);
  assert.deepEqual(got.map((each) => [each.name, each.link]), [["/data/etc/passwd", ""], ["/data/abs", ""], ["/data/h", "/data/x"]]);
});

test("references are read as docker reads them", () => {
  const names = (ref: string) => { const at = parse(ref); return [at.registry, at.repository, at.tag, familiar(at)]; };
  assert.deepEqual(names("busybox"), ["docker.io", "library/busybox", "latest", "busybox"]);
  assert.deepEqual(names("me/app:1"), ["docker.io", "me/app", "1", "me/app"]);
  assert.deepEqual(names("localhost:5000/a/b"), ["localhost:5000", "a/b", "latest", "localhost:5000/a/b"]);
  assert.equal(parse(`a@sha256:${"0".repeat(64)}`).tag, undefined);
  for (const bad of ["", "A/b", "a:b:c d", "../x", "a//b", "a:-t"]) assert.throws(() => parse(bad), /invalid reference/, bad);
});

test("entrypoint and command over the image's", () => {
  const image = { Entrypoint: ["/e"], Cmd: ["c"] };
  assert.deepEqual(words({}, image), ["/e", "c"]);
  assert.deepEqual(words({ Cmd: ["x"] }, image), ["/e", "x"]);
  assert.deepEqual(words({ Entrypoint: ["/n"] }, image), ["/n"]);
  assert.deepEqual(words({ Entrypoint: [""], Cmd: ["x"] }, image), ["x"]);
});

test("who watches decides how the command runs, and a restart policy outweighs it", () => {
  const base = { Image: "x" };
  assert.equal(modeOf({ ...base, AttachStdout: true }, {}), "session");
  assert.equal(modeOf(base, {}), "service");
  assert.equal(modeOf({ ...base, AttachStdout: true }, { RestartPolicy: { Name: "always" } }), "service");
  assert.equal(modeOf({ ...base, AttachStdout: true, Labels: { "com.docker.compose.project": "p" } }, {}), "service");
  assert.equal(modeOf({ ...base, Tty: true }, {}), "session");
});

test("variables, binds, signals and names", () => {
  assert.deepEqual(envOf(["A=1", "B=2"], ["A=x=y", "B"]), { A: "x=y" });
  assert.deepEqual(parseBind("/a:/b/../c:ro,z"), { from: "/a", at: "/c", readonly: true });
  assert.deepEqual(parseBind("C:\\x:/b"), { from: "C:\\x", at: "/b", readonly: false });
  assert.throws(() => parseBind("/a:b"), /absolute/);
  assert.equal(signalNumber("SIGQUIT"), 3);
  assert.equal(signalNumber("15"), 15);
  assert.throws(() => signalNumber("NOPE"), /Invalid signal/);
  assert.ok(dnsName("web-1") && !dnsName("a_b") && !dnsName("-a") && !dnsName(""));
});

test("how the command ended is taken out of the log, with what came before it", () => {
  assert.deepEqual(endingIn("abc\u0001vxdock ended 42"), { before: "abc", code: 42 });
  assert.equal(endingIn("vxdock ended 42"), undefined);
  assert.equal(endingIn("\u0001vxdock ended 42 of 50"), undefined);
});

test("the last lines, wherever the pieces were cut", () => {
  const all = [said("a\nb"), said("b\nc\n"), said("d\n")];
  const text = (n: number) => Buffer.concat(lastLines(all, n).map((each) => each.bytes)).toString();
  assert.deepEqual([text(0), text(1), text(2), text(3), text(9)], ["", "d\n", "c\nd\n", "bb\nc\nd\n", "a\nbb\nc\nd\n"]);
});

test("a reader gets what was, then what comes, and is let go at the end", async () => {
  const hub = new Hub();
  hub.say(said("1"));
  const got: string[] = [];
  const read = hub.read((each) => got.push(Buffer.from(each.bytes).toString()), { past: [...hub.said], follow: true });
  hub.say(said("2"));
  hub.end();
  await read;
  hub.say(said("3"));
  assert.deepEqual(got, ["1", "2"]);
  assert.deepEqual([...framed(2, Buffer.from("hi"))], [2, 0, 0, 0, 0, 0, 0, 2, 104, 105]);
});

test("docker commit --change", () => {
  const got = change({ Env: ["A=1"], Cmd: ["old"] }, ['CMD ["a","b"]', "ENV A=2 B=\"x y\"", "LABEL k=v", "EXPOSE 80 53/udp", "WORKDIR /w"]);
  assert.deepEqual(got, { Env: ["A=2", "B=x y"], Cmd: ["a", "b"], Labels: { k: "v" }, ExposedPorts: { "80/tcp": {}, "53/udp": {} }, WorkingDir: "/w" });
  assert.deepEqual(change({}, ["ENTRYPOINT run it"]).Entrypoint, ["/bin/sh", "-c", "run it"]);
  assert.throws(() => change({}, ["RUN rm -r /"]), /not a change/);
});

test("filters, and time as docker says it", () => {
  assert.deepEqual(filtersOf('{"label":{"a=b":true}}'), { label: ["a=b"] });
  assert.ok(labelled({ a: "b" }, ["a=b", "a"]) && !labelled({ a: "b" }, ["a=c"]) && !labelled(null, ["a"]));
  assert.ok(named("web-1", ["^/web"]) && named("web-1", ["eb"]) && !named("web-1", ["db"]));
  assert.deepEqual([500, 1000, 59_000, 61_000, 7_200_000, 86_400_000 * 3].map(ago), ["Less than a second", "1 second", "59 seconds", "About a minute", "2 hours", "3 days"]);
  assert.equal(statusFor(new SyntaxError("x")), 400);
});
