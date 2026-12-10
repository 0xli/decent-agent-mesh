import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { attachFileReceiver, safeName } from "../files.mjs";
import { createOutbox } from "../outbox.mjs";

const MESH = resolve(new URL("../mesh", import.meta.url).pathname);

function makePeer(friendsList = []) {
  const listeners = { inline: [], offer: [], complete: [], cancel: [] };
  const accepted = [];
  const cancelled = [];
  const inlineSent = [];
  const fileSent = [];
  let seq = 0;

  return {
    friendsList,
    accepted,
    cancelled,
    inlineSent,
    fileSent,
    friends: () => friendsList,
    isNativeFriend: (id) => Boolean(friendsList.find((f) => f.pubkey === id && f.native)),
    onInlineFile: (cb) => listeners.inline.push(cb),
    onFile: (cb) => listeners.offer.push(cb),
    onFileComplete: (cb) => listeners.complete.push(cb),
    onFileCancel: (cb) => listeners.cancel.push(cb),
    acceptFile: (id, num) => accepted.push({ id, num }),
    cancelFile: (id, num, isSending) => cancelled.push({ id, num, isSending }),
    cancelFileById: (id, fileId, isSending) => { cancelled.push({ id, fileId, isSending }); return true; },
    sendInlineFile: async (id, opts) => { inlineSent.push({ id, ...opts }); return { delivery: "inline" }; },
    sendFile: (id, data, opts) => {
      const fileId = `fid-${++seq}`;
      fileSent.push({ id, fileId, size: data.length, name: opts.name });
      return fileId;
    },
    emitInline: (evt) => listeners.inline.forEach((cb) => cb(evt)),
    emitOffer: (offer) => listeners.offer.forEach((cb) => cb(offer)),
    emitComplete: (p) => listeners.complete.forEach((cb) => cb(p)),
    emitCancel: (p) => listeners.cancel.forEach((cb) => cb(p)),
  };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const readJsonl = (p) => existsSync(p) ? readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];

test("safeName strips traversal and unsafe chars", () => {
  assert.equal(safeName("../../etc/passwd"), "passwd");
  assert.equal(safeName("...hidden.mp4"), "hidden.mp4");
  assert.equal(safeName("ep2 video (final).mp4"), "ep2_video_final_.mp4");
  assert.equal(safeName(""), "file");
});

test("attachFileReceiver: saves inline & transferred files from friends, drops non-friends and oversized", () => {
  const home = mkdtempSync(join(tmpdir(), "mesh-file-rx-"));
  try {
    const peer = makePeer([{ pubkey: "FRIEND1", userid: "FRIEND1", status: "online" }]);
    attachFileReceiver({ home, peer, maxBytes: 1024 });

    // 1. Inline audio from friend
    peer.emitInline({ pubkey: "FRIEND1", name: "../voice.m4a", data: Buffer.from("audio-bytes"), fileType: "audio", via: "online" });
    // 2. Non-friend inline ignored
    peer.emitInline({ pubkey: "STRANGER", name: "evil.txt", data: Buffer.from("nope"), fileType: "text", via: "online" });
    // 3. Transfer offer from friend -> auto-accepted -> saved on complete
    peer.emitOffer({ friendId: "FRIEND1", fileNumber: 7, fileId: "abc", name: "ep2-zh.mp4", size: 512 });
    assert.deepEqual(peer.accepted, [{ id: "FRIEND1", num: 7 }]);
    peer.emitComplete({ friendId: "FRIEND1", sending: false, name: "ep2-zh.mp4", data: Buffer.from("video-bytes") });
    // 4. Oversized offer refused and cancelled
    peer.emitOffer({ friendId: "FRIEND1", fileNumber: 8, fileId: "big", name: "huge.mp4", size: 99999 });
    assert.deepEqual(peer.cancelled, [{ id: "FRIEND1", num: 8, isSending: false }]);
    // 5. Outbound sending complete does not write to inbox
    peer.emitComplete({ friendId: "FRIEND1", sending: true, name: "mine.mp4", data: Buffer.from("out") });

    const inbox = readJsonl(join(home, "inbox.jsonl"));
    assert.equal(inbox.length, 2);
    assert.match(inbox[0].text, /\[audio\] voice\.m4a \(11 bytes\) saved to /);
    assert.equal(readFileSync(inbox[0].file, "utf8"), "audio-bytes");
    assert.match(inbox[1].text, /\[video\] ep2-zh\.mp4 \(11 bytes\) saved to /);
    assert.equal(readFileSync(inbox[1].file, "utf8"), "video-bytes");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("outbox send-file: transfers to online JS peer and retries while offline", async () => {
  const home = mkdtempSync(join(tmpdir(), "mesh-file-tx-"));
  const sample = join(home, "clip.mp4");
  writeFileSync(sample, Buffer.from("mp4-payload-12345"));
  try {
    const friends = [{ pubkey: "NOOR", userid: "NOOR", status: "offline", protoVersion: 3 }];
    const peer = makePeer(friends);
    const ob = createOutbox({ peer, home, hasExpress: true, tickMs: 30, retryBaseMs: 40, retryMaxMs: 80 });
    ob.start();

    appendFileSync(join(home, "outbox.jsonl"), JSON.stringify({ type: "send-file", to: "NOOR", path: sample, name: "ep2.mp4" }) + "\n");
    await wait(90);
    assert.equal(peer.fileSent.length, 0, "offline friend should not start transfer yet");

    // Friend comes online -> sendFile starts -> complete fires -> receipt written
    friends[0].status = "online";
    await wait(120);
    assert.equal(peer.fileSent.length, 1);
    assert.equal(peer.fileSent[0].name, "ep2.mp4");
    peer.emitComplete({ friendId: "NOOR", sending: true, fileId: peer.fileSent[0].fileId });
    await wait(80);
    ob.stop();

    const sent = readJsonl(join(home, "sent.jsonl"));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, "send-file");
    assert.equal(sent[0].delivery, "transferred");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("outbox send-file: native Beagle client uses sendInlineFile and rejects oversized inline files", async () => {
  const home = mkdtempSync(join(tmpdir(), "mesh-file-native-"));
  const small = join(home, "thumb.jpg");
  const big = join(home, "big.mp4");
  writeFileSync(small, Buffer.from("jpg-bytes"));
  writeFileSync(big, Buffer.alloc(4096, 1));
  try {
    const peer = makePeer([{ pubkey: "IPHONE", userid: "IPHONE", status: "online", native: true, protoVersion: 1 }]);
    const ob = createOutbox({ peer, home, hasExpress: false, tickMs: 25, inlineMaxBytes: 1024 });
    ob.start();

    appendFileSync(join(home, "outbox.jsonl"),
      JSON.stringify({ type: "send-file", to: "IPHONE", path: small, name: "thumb.jpg" }) + "\n" +
      JSON.stringify({ type: "send-file", to: "IPHONE", path: big, name: "big.mp4" }) + "\n",
    );
    await wait(150);
    ob.stop();

    assert.equal(peer.inlineSent.length, 1);
    assert.equal(peer.inlineSent[0].fileType, "image");
    const sent = readJsonl(join(home, "sent.jsonl"));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].delivery, "inline");
    const dl = readJsonl(join(home, "deadletter.jsonl"));
    assert.equal(dl.length, 1);
    assert.match(dl[0].error, /too large for native inline/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI mesh send-file queues valid file and rejects missing/empty files", () => {
  const home = mkdtempSync(join(tmpdir(), "mesh-cli-file-"));
  const f = join(home, "hello.txt");
  const empty = join(home, "empty.txt");
  writeFileSync(f, "hello mesh");
  writeFileSync(empty, "");
  try {
    const env = { ...process.env, DECENT_PEER_HOME: home };
    const out = execFileSync(process.execPath, [MESH, "send-file", "NOOR_ID", f, "--name", "custom.txt"], { env, encoding: "utf8" });
    assert.match(out, /queued file -> NOOR_ID \(custom\.txt, 10 bytes\)/);
    const queued = readJsonl(join(home, "outbox.jsonl"));
    assert.equal(queued.length, 1);
    assert.deepEqual(queued[0], { type: "send-file", to: "NOOR_ID", path: f, name: "custom.txt" });

    assert.throws(() => execFileSync(process.execPath, [MESH, "send-file", "NOOR_ID", join(home, "missing.mp4")], { env, stdio: "pipe" }));
    assert.throws(() => execFileSync(process.execPath, [MESH, "send-file", "NOOR_ID", empty], { env, stdio: "pipe" }));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
