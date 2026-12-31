#!/usr/bin/env node
// peerd — always-on Decent peer daemon = an agent's P2P inbox/outbox.
// Pure JS, normal user privilege, messaging only (no TUN / virtual IP).
// Holds ONE warm Carrier connection so the agent never pays DHT-join latency
// per message. The agent interacts only with local files (no network in the
// agent's own commands):
//   inbox.jsonl     <- daemon appends every received text  {ts,from,text,via}
//   outbox.jsonl    -> agent appends commands; daemon sends them:
//                        {"type":"send","to":"<userid>","text":"..."}
//                        {"type":"friend","to":"<address>","hello":"..."}
//                        {"type":"accept","to":"<userid>"}
//                        {"type":"file"|"inline-file",…}  run as send-file since 0.4.11 (the outcome is told)
//                        {"type":"withdraw","file":<number>,"ref":"…"}  take a waiting file back (files-withdraw.mjs)
//                        {"type":"diag","to":"<userid>"} or {"type":"diag","ids":[...]}  -> diag.json
//                        {"type":"notify","to":"<userid>","text":"..."}  one push banner, never retried
//   downloads/      <- files friends send; each also gets an inbox line {ts,from,text,file}
//   canary.jsonl    <- MESH-CANARY-ACK answers (canary.sh); canary traffic never reaches the inbox
//   sent.jsonl      <- one receipt per finished outbox line {ts,line,type,to,delivery,attempts}
//   deadletter.jsonl <- outbox lines that can never be sent (bad id, not a friend, gave up)
//   requests.jsonl  <- daemon appends incoming friend requests {ts,from,hello}
//   friends.json    <- daemon snapshots peer.friends()
//   status.json     <- {name,address,userid,online,joined,express,profile,pid,web,ts}
//   profile.json    -> what friends see {name,description,avatar}; applied live (see profile.mjs)
//   peerd.pid       <- pid of the running daemon (one daemon per DECENT_PEER_HOME)
// Offline delivery: messages to a friend whose daemon is down go to the Express
// store-and-forward node (from https://beagle.chat/assets/bgservers.json) and are
// collected when it comes back.
// Trusted 2+-agent mesh: auto-accepts friend requests from IDs listed in
// ~/.decent-peer/allow.txt (one userid/address per line); others just logged.
//
// This file runs ONE identity per process. To run several identities in one
// process, see host.mjs (`mesh host ...`); both run the same code (node.mjs).
//
// Env: DECENT_PEER_DIST (path to peer dist/index.js), DECENT_PEER_HOME
// (default ~/.decent-peer), AGENT_NAME (default display name), MESH_WEB_PORT
// (serve the read-only web view on 127.0.0.1:<port>; `mesh start --web` sets it),
// DECENT_TCP_ONLY_BOOTSTRAP=1 (same as config.json "tcpOnlyBootstrap": true),
// DECENT_RELAY_BRIDGE=1|0|<wss URL> (same as config.json "relayBridge"); see node.mjs.
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createNode, homeHolder } from "./node.mjs";
import { pinOutboxStart } from "./outbox.mjs";
import { checkKeyFile } from "./keyfile.mjs";
import { checkStartupLock } from "./backup.mjs";

const HOME = process.env.DECENT_PEER_HOME || join(homedir(), ".decent-peer");
mkdirSync(HOME, { recursive: true, mode: 0o700 });
// Every file the daemon creates (the key, the friend store, the inbox) is this user's only.
process.umask(0o077);
const P = (f) => join(HOME, f);
const NAME = process.env.AGENT_NAME || "agent";
const now = () => new Date().toISOString();
const log = (m) => console.log(`[${now()}] ${m}`);

// One daemon per identity: two would pump the same outbox (every message twice) and split the inbox.
// That covers another peerd (peerd.pid), a mesh host running this home (peerd.host), and a daemon
// that keeps no pid file (an older agent-mesh, or one run from another folder), which shows only as
// a fresh heartbeat in status.json (rewritten every 30 s).
const PIDF = P("peerd.pid");
try { await checkStartupLock(HOME); } catch (e) { console.error(`not started: ${e.message}`); process.exit(1); }
{
  const holder = homeHolder(HOME);
  if (holder) { console.error(`${holder}; not starting a second one`); process.exit(3); }
}
// No new identity in place of one whose key file is missing or damaged (keyfile.mjs);
// checked before the pid file, so `mesh start` sees the exit and prints why.
try { checkKeyFile(HOME); }
catch (e) { log(`not started: ${e.message}`); process.exit(1); }
// The outbox starts later (after the join or the mailbox fallback); a command written
// after `mesh start` returns must not be taken for history then.
pinOutboxStart(HOME, log);
writeFileSync(PIDF, String(process.pid));

process.on("unhandledRejection", (e) => log(`unhandledRejection: ${e?.message ?? e}`));
// Mesh bug #1 evidence: never exit silently — every death leaves a trace.
// A host with no UDP egress fails UDP sends with ENETUNREACH / EPERM. The peer still
// fires a few fire-and-forget datagrams (e.g. LAN hole punching) whose socket error
// has no listener; that error is harmless (the TCP relays carry the traffic), so it
// must not kill the daemon. Every other uncaught error still exits.
const UDP_SEND_ERRORS = new Set(["ENETUNREACH", "EPERM", "EACCES", "ENETDOWN", "EHOSTUNREACH"]);
let udpSendErrors = 0;
process.on("uncaughtException", (e) => {
  if (e?.syscall === "send" && UDP_SEND_ERRORS.has(e?.code)) {
    if (udpSendErrors++ % 100 === 0) log(`udp send failed (${e.code}); ignored, ${udpSendErrors} so far — no UDP egress? see tcpOnlyBootstrap`);
    return;
  }
  log(`uncaughtException: ${e?.stack ?? e}`); process.exit(1);
});
const dropPid = () => { try { if (Number(readFileSync(PIDF, "utf8")) === process.pid) unlinkSync(PIDF); } catch {} };
process.on("exit", (code) => { dropPid(); try { log(`process exit code=${code}`); } catch {} });

const node = createNode({ home: HOME, name: NAME, log, webPort: process.env.MESH_WEB_PORT || null, processNoUdp: true });
// Registered before the network work, so `mesh stop` during a slow join still exits cleanly.
let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  await node.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

try { await node.start(); }
catch (e) { log(`not started: ${e.message}`); process.exit(1); }
