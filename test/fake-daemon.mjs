// Test helper for withdraw.test.mjs: the real outbox with a fake peer, in a process of its own.
// The friend's state is read from <home>/fake-online (exists = online); everything the fake peer
// is asked to send is recorded in <home>/fake-calls.jsonl. No network, no key.
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createOutbox, OUTBOX_COMMANDS } from "../outbox.mjs";

const home = process.env.DECENT_PEER_HOME, id = process.env.FAKE_FRIEND;
const P = (f) => join(home, f);
const record = (o) => appendFileSync(P("fake-calls.jsonl"), JSON.stringify(o) + "\n");
let done;
const peer = {
  friends: () => [{ pubkey: id, userid: id, name: "Tess", protoVersion: 2, status: existsSync(P("fake-online")) ? "online" : "offline" }],
  onFileComplete: (cb) => { done = cb; },
  sendFile(to, data, o) {
    record({ fn: "transfer", to, text: Buffer.from(data).toString() });
    setTimeout(() => done({ friendId: to, fileId: o.fileId, sending: true }), 30);
    return o.fileId;
  },
  sendText: async (to) => { record({ fn: "text", to }); return { delivery: "acked" }; },
  sendTextUntilAck: async (to) => { record({ fn: "inline", to }); return { delivery: "acked" }; },
};
writeFileSync(P("peerd.pid"), String(process.pid));
writeFileSync(P("friends.json"), JSON.stringify(peer.friends()));
writeFileSync(P("status.json"), JSON.stringify({ online: true, pid: process.pid, commands: OUTBOX_COMMANDS, ts: new Date().toISOString() }));
createOutbox({ peer, home, hasExpress: false, tickMs: 10, retryBaseMs: 600_000, retryMaxMs: 600_000 }).start();
process.on("disconnect", () => process.exit(0));
process.send?.("up");
