// Mesh host, no network: identities.json from `mesh host add|remove`, --id routing,
// stop of a hosted identity never signals a process, home locks, the additive relay hook.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_BOOTSTRAPS, homeHolder } from "../node.mjs";
import { install } from "../relay-bridge.mjs";

const MESH = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "mesh");
// Never the real ~/.decent-peer: HOME points at a scratch dir unless a test sets DECENT_PEER_HOME.
const SAFE_HOME = realpathSync(mkdtempSync(join(tmpdir(), "mesh-host-home-")));
const env = (extra = {}) => {
  const e = { ...process.env, HOME: SAFE_HOME };
  for (const k of ["MESH_ID", "DECENT_PEER_HOME", "MESH_HOST_DIR"]) delete e[k];
  return { ...e, ...extra };
};
process.on("exit", () => rmSync(SAFE_HOME, { recursive: true, force: true }));
const run = (args, extra) => spawnSync(process.execPath, [MESH, ...args], { env: env(extra), encoding: "utf8" });
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "mesh-host-")));
const sleeper = () => spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });

test("host add / list / --id / remove", () => {
  const root = tmp();
  try {
    const host = join(root, "host");
    let r = run(["--host", host, "host", "add", "alice"]);
    assert.equal(r.status, 0, r.stderr);
    r = run(["--host", host, "host", "add", "bob", "--home", join(root, "bob"), "--web", "8799"]);
    assert.equal(r.status, 0, r.stderr);
    const cfg = JSON.parse(readFileSync(join(host, "identities.json"), "utf8")).identities;
    assert.deepEqual(Object.keys(cfg), ["alice", "bob"]);
    assert.equal(cfg.alice.home, join(host, "ids", "alice"));
    assert.equal(cfg.bob.home, join(root, "bob"));
    assert.equal(cfg.bob.web, 8799);
    assert.deepEqual(JSON.parse(readFileSync(join(root, "bob", "hosted.json"), "utf8")), { host, name: "bob" });
    assert.notEqual(run(["--host", host, "host", "add", "bob2", "--home", join(root, "bob")]).status, 0, "one home, one name");
    assert.notEqual(run(["--host", host, "host", "add", "../x"]).status, 0, "bad name");

    const list = JSON.parse(run(["--host", host, "host", "list", "--json"]).stdout);
    assert.equal(list.pid, null);
    assert.deepEqual(list.identities.map((x) => [x.name, x.state]), [["alice", "host down"], ["bob", "host down"]]);

    // --id picks the home; MESH_HOST_DIR works like --host; MESH_ID like --id.
    assert.match(run(["--host", host, "--id", "bob", "status"]).stdout, new RegExp(`home ${join(root, "bob")}`));
    assert.match(run(["--id=bob", "status"], { MESH_HOST_DIR: host }).stdout, /hosted identity "bob"; host not running/);
    assert.match(run(["status"], { MESH_HOST_DIR: host, MESH_ID: "alice" }).stdout, new RegExp(`home ${join(host, "ids", "alice")}`));
    r = run(["--host", host, "--id", "nobody", "status"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no identity "nobody"/);

    // DECENT_PEER_HOME of a hosted home: stop/start go to identities.json, not to a signal.
    r = run(["stop"], { DECENT_PEER_HOME: join(root, "bob") });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /not running \(hosted identity "bob"/);
    assert.equal(JSON.parse(readFileSync(join(host, "identities.json"), "utf8")).identities.bob.enabled, false);
    r = run(["--host", host, "--id", "bob", "start"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /enabled; its host is not running/);
    assert.equal(JSON.parse(readFileSync(join(host, "identities.json"), "utf8")).identities.bob.enabled, true);

    r = run(["--host", host, "host", "remove", "bob"]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!existsSync(join(root, "bob", "hosted.json")));
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(host, "identities.json"), "utf8")).identities), ["alice"]);
    assert.match(run(["status"], { DECENT_PEER_HOME: join(root, "bob") }).stdout, /daemon {3}not running/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("mesh stop never signals a host that runs the home under a name it no longer lists", async () => {
  const root = tmp();
  const p = sleeper();
  try {
    await new Promise((r) => setTimeout(r, 200));
    writeFileSync(join(root, "peerd.host"), JSON.stringify({ pid: p.pid, host: join(root, "h"), name: "x" }));
    const r = run(["stop"], { DECENT_PEER_HOME: root });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /mesh --host .* --id x stop/);
    assert.equal(p.exitCode, null);
    assert.doesNotThrow(() => process.kill(p.pid, 0), "the 'host' is still alive");
    assert.match(run(["status"], { DECENT_PEER_HOME: root }).stdout, new RegExp(`running, hosted as "x" in host pid ${p.pid}`));
  } finally { p.kill(); rmSync(root, { recursive: true, force: true }); }
});

test("homeHolder: peerd.pid, peerd.host and a fresh heartbeat hold a home; dead pids do not", async () => {
  const root = tmp();
  const p = sleeper();
  try {
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(homeHolder(root), null);
    writeFileSync(join(root, "peerd.host"), JSON.stringify({ pid: p.pid, host: "/h", name: "x" }));
    assert.match(homeHolder(root), /hosted by the mesh host at \/h/);
    assert.equal(homeHolder(root, p.pid), null, "the holder itself");
    writeFileSync(join(root, "peerd.host"), JSON.stringify({ pid: 999999, host: "/h", name: "x" }));
    assert.equal(homeHolder(root), null, "dead host");
    writeFileSync(join(root, "peerd.pid"), String(p.pid));
    assert.match(homeHolder(root), /peerd already running/);
    rmSync(join(root, "peerd.pid"));
    const st = (o) => writeFileSync(join(root, "status.json"), JSON.stringify({ online: true, ts: new Date().toISOString(), ...o }));
    st({ host: { pid: 999999 } });
    assert.equal(homeHolder(root), null, "fresh heartbeat of a dead host");
    st({ host: { pid: p.pid } });
    assert.match(homeHolder(root), /already running/);
    st({});
    assert.match(homeHolder(root), /already running/, "no pid at all: an older daemon");
  } finally { p.kill(); rmSync(root, { recursive: true, force: true }); }
});

test("relay bridge: one net.connect hook, each install adds its relays", () => {
  const a = "203.0.113.1:33445", b = "203.0.113.2:3389";
  install(["ws://127.0.0.1:9/a"], [a]);
  const hook = net.connect;
  install(["ws://127.0.0.1:9/b"], [b]);
  assert.equal(net.connect, hook, "hooked once");
  for (const [host, port] of [["203.0.113.1", 33445], ["203.0.113.2", 3389]]) {
    const s = net.connect({ host, port });
    s.on("error", () => {});
    assert.equal(s.constructor.name, "BridgeSocket", `${host}:${port} goes through the bridge`);
    s.destroy();
  }
  const raw = net.connect({ host: "127.0.0.1", port: 9 });
  raw.on("error", () => {});
  assert.equal(raw.constructor.name, "Socket", "other connections are untouched");
  raw.destroy();
});

// peer takes the first three relays in list order (tcp-relay-pool.js start()). Older
// versions have 13.58.208.50 first and, up to peer 0.1.199, send there whoever is on it:
// it must stay among our first three, after our own two nodes (client-kit, 2026-12-26).
test("default relays: our two nodes, then 13.58.208.50, then 18.216.102.47", () => {
  const hosts = DEFAULT_BOOTSTRAPS.map((n) => n.host);
  assert.deepEqual(hosts.slice(0, 4), ["144.202.113.167", "149.28.98.141", "13.58.208.50", "18.216.102.47"]);
  assert.equal(new Set(hosts).size, hosts.length, "no relay listed twice");
});
