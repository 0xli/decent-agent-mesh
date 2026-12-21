// keyfile.mjs — an identity's key file (<home>/peer.save) and the state a
// `mesh start --via` session leaves behind (<home>/peer.save.mesh.json).
//
// Rules (bug fix, 0.4.4):
//   - peer.save is never moved aside or rewritten in place. A change is written
//     to a temp file in the same folder, fsynced, then renamed over it, so a
//     failure at any step leaves the old file byte for byte.
//   - The session's state (friends, delivered ids, mailbox, announce key,
//     profile) lives in peer.save.mesh.json, not in peer.save. A 0.4.3
//     peer.save that still carries a "meshState" field is rewritten once, as the
//     keypair only, after its state is safely in peer.save.mesh.json.
//   - A local start adds the session's friends that the local friend store does
//     not have yet, so friends made through --via carry over.
//   - The identity's files are created mode 600, and existing ones this user owns
//     are set to 600.
//   - A start refuses to create a new identity when peer.save is missing or
//     unreadable but some other key file is there (peer.save.prev, .bak-*,
//     .tmp-*): it says how to restore instead. A new identity is created only
//     when there is no key file of any kind.
// No key material goes into a message or a log line.
import * as nodeFs from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

export const KEY_FORMAT = "decent-peer-tox-keypair-v1";
export const MESH_FILE = "peer.save.mesh.json";
export const MESH_FORMAT = "agent-mesh-state-v1";
export const FRIEND_STORE = "peer.save.friends.json";
const HEX32 = /^[0-9a-f]{64}$/i;
// The identity's files: the key and the SDK's state beside it, plus the session state.
const OWNED = [
  "peer.save", FRIEND_STORE, `${FRIEND_STORE}.delivered.json`, "peer.save.mailbox.json",
  "announce-data-key.json", MESH_FILE, "peer.save.prev",
];
const BACKUP = /^peer\.save\.(prev|bak-.+|tmp-.+)$/;

/**
 * Write `data` to `path` so a reader only ever sees the old file or the whole new
 * one: a temp file in the same folder, written, fsynced, renamed over `path`, then
 * the folder fsynced. On any error the temp file is removed and `path` is untouched.
 * `fs` is for tests (a failing write).
 */
export function writeAtomic(path, data, { mode = 0o600, fs = nodeFs } = {}) {
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, "wx", mode);
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.chmodSync(tmp, mode);   // the umask may have cut the mode at open
    fs.renameSync(tmp, path);
  } catch (e) {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
  // Make the rename itself durable. Not every platform can fsync a folder; the
  // file is already in place, so a failure here is not an error.
  try { const d = fs.openSync(dirname(path), "r"); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } } catch {}
}

/** The key file at `path`, parsed, if it is a key file of this format; else null. */
export function readKeyFile(path, fs = nodeFs) {
  try {
    const d = JSON.parse(fs.readFileSync(path, "utf8"));
    return d && d.format === KEY_FORMAT && HEX32.test(d.publicKey ?? "") && HEX32.test(d.secretKey ?? "") ? d : null;
  } catch { return null; }
}

/** Other key files in `home` (peer.save.prev, .bak-*, .tmp-*), newest first. */
export function keyBackups(home, fs = nodeFs) {
  let names = [];
  try { names = fs.readdirSync(home).filter((n) => BACKUP.test(n)); } catch { return []; }
  const at = (n) => { try { return fs.statSync(join(home, n)).mtimeMs; } catch { return 0; } };
  return names.sort((a, b) => at(b) - at(a));
}

/**
 * Before a start: may this home's peer.save be used, or created? Returns
 * {exists: true} for a good key file, {exists: false} when there is no key file
 * of any kind (the SDK then creates a new identity). Throws, with what to do,
 * when peer.save is missing or unreadable and something else may hold the key:
 * the SDK would otherwise make a new identity and the old one's friends are gone.
 */
export function checkKeyFile(home, fs = nodeFs) {
  const save = join(home, "peer.save");
  let present = true;
  try { fs.lstatSync(save); } catch (e) { if (e.code === "ENOENT") present = false; else throw e; }
  if (present) {
    if (readKeyFile(save, fs)) return { exists: true };
    throw new Error(`${save} is not a readable ${KEY_FORMAT} key file (empty, damaged or not JSON). ` +
      `Not starting: that would replace this identity with a new one. ` +
      restoreHint(home, keyBackups(home, fs), true));
  }
  const b = keyBackups(home, fs);
  if (!b.length) return { exists: false };
  throw new Error(`${save} is missing, but ${b.map((n) => join(home, n)).join(", ")} ${b.length > 1 ? "are" : "is"} here. ` +
    `Not starting: that would create a new identity in place of this one. ` + restoreHint(home, b, false));
}
function restoreHint(home, b, present) {
  const save = join(home, "peer.save");
  // Only a file that reads as a key file is worth restoring (a 0.4.3 failed write can leave a partial .tmp-*).
  const good = b.find((n) => readKeyFile(join(home, n)));
  if (!good) {
    const what = [present ? save : null, b.length ? (b.length > 1 ? "those files" : "that file") : null].filter(Boolean).join(" and ");
    return `${b.length ? `None of ${b.length > 1 ? "those files" : "them"} reads as a key file. ` : ""}Restore peer.save from your own copy of it, or move ${what} out of ${home} to create a new identity.`;
  }
  return `The newest one that reads as a key file is ${join(home, good)}. To restore, check it is this identity ` +
    `(DECENT_PEER_HOME=$(mktemp -d) mesh import <file> prints its userid), then: ` +
    `${present ? `mv '${save}' '${save}.damaged' && ` : ""}cp -p '${join(home, good)}' '${save}' && mesh start. ` +
    `To create a new identity instead, move ${b.length > 1 ? "these files" : "that file"} out of ${home}.`;
}

/** The session state shape memnode/sessions use: version 1, its parts as strings, a profile object. */
const STATE_KEYS = ["friends", "delivered", "mailbox", "announceKey"];
export function checkState(st) {
  if (!st || typeof st !== "object" || Array.isArray(st) || st.v !== 1) return false;
  if (st.profile !== undefined && (typeof st.profile !== "object" || st.profile === null || Array.isArray(st.profile))) return false;
  return STATE_KEYS.every((k) => st[k] === undefined || typeof st[k] === "string");
}

/**
 * The session state for the identity with this public key (hex): from
 * peer.save.mesh.json, else (a 0.4.3 home) from peer.save's meshState field.
 * Returns {meshState, source} or null. A state file for another key is ignored.
 */
export function readMeshState(home, publicKey, fs = nodeFs) {
  const pk = String(publicKey).toLowerCase();
  try {
    const m = JSON.parse(fs.readFileSync(join(home, MESH_FILE), "utf8"));
    if (m?.format === MESH_FORMAT && String(m.publicKey).toLowerCase() === pk && checkState(m.meshState)) return { meshState: m.meshState, source: MESH_FILE };
  } catch {}
  const doc = readKeyFile(join(home, "peer.save"), fs);
  if (doc && doc.publicKey.toLowerCase() === pk && checkState(doc.meshState)) return { meshState: doc.meshState, source: "peer.save" };
  return null;
}

/**
 * Keep the state a session returned at `mesh stop`: written to peer.save.mesh.json
 * (atomic, mode 600). Then, only if peer.save still holds this identity's key and
 * carries a 0.4.3 meshState field, peer.save is rewritten once as the keypair only
 * (atomic). peer.save is otherwise not written. Throws on any failure, with
 * peer.save as it was. Returns {migrated}.
 */
export function saveMeshState(home, publicKey, meshState, { fs = nodeFs } = {}) {
  const pk = String(publicKey).toLowerCase();
  if (!checkState(meshState)) throw new Error("the state has an unexpected shape");
  const save = join(home, "peer.save");
  const doc = readKeyFile(save, fs);
  if (!doc || doc.publicKey.toLowerCase() !== pk) throw new Error("peer.save on disk is no longer this identity's key file");
  const out = Buffer.from(JSON.stringify({ format: MESH_FORMAT, publicKey: pk, savedAt: new Date().toISOString(), meshState }, null, 2) + "\n");
  writeAtomic(join(home, MESH_FILE), out, { fs });
  if (!Object.prototype.hasOwnProperty.call(doc, "meshState")) return { migrated: false };
  const key = Buffer.from(JSON.stringify({ format: KEY_FORMAT, publicKey: doc.publicKey, secretKey: doc.secretKey }, null, 2) + "\n");
  try {
    // Check again just before the rename: never replace a file that changed meanwhile.
    const again = readKeyFile(save, fs);
    if (!again || again.publicKey.toLowerCase() !== pk || again.secretKey.toLowerCase() !== doc.secretKey.toLowerCase()) throw new Error("peer.save changed while it was being rewritten");
    writeAtomic(save, key, { fs });
  } finally { key.fill(0); }
  return { migrated: true };
}

/**
 * The blob a session opens with: the keypair from peer.save plus the session
 * state (peer.save.mesh.json, or a 0.4.3 peer.save's own), as one JSON buffer.
 * Null if peer.save is not a key file. The caller wipes the buffer after use.
 */
export function sessionBlob(home, fs = nodeFs) {
  const doc = readKeyFile(join(home, "peer.save"), fs);
  if (!doc) return null;
  const st = readMeshState(home, doc.publicKey, fs);
  const o = { format: KEY_FORMAT, publicKey: doc.publicKey, secretKey: doc.secretKey, ...(st ? { meshState: st.meshState } : {}) };
  return { publicKey: doc.publicKey.toLowerCase(), blob: Buffer.from(JSON.stringify(o)), source: st?.source ?? null };
}

/**
 * Before a local start: add the friends in this identity's session state that
 * the local friend store (peer.save.friends.json) does not have, as they are.
 * Friends already there are left alone. Returns the number added (0 when there is
 * no state, or nothing new). Throws only if the friend store cannot be written.
 */
export function mergeMeshFriends(home, publicKey, { fs = nodeFs } = {}) {
  const st = readMeshState(home, publicKey, fs);
  if (!st || typeof st.meshState.friends !== "string") return 0;
  let theirs;
  try { theirs = JSON.parse(st.meshState.friends); } catch { return 0; }
  if (!Array.isArray(theirs)) return 0;
  const path = join(home, FRIEND_STORE);
  let mine = [];
  try { mine = JSON.parse(fs.readFileSync(path, "utf8")); } catch (e) { if (e.code !== "ENOENT") mine = null; }
  // A friend store that exists but cannot be read is the SDK's to deal with: never overwrite it.
  if (!Array.isArray(mine)) return 0;
  const have = new Set(mine.map((r) => r?.pubkey));
  const add = theirs.filter((r) => r && typeof r.pubkey === "string" && r.pubkey && !have.has(r.pubkey) && have.add(r.pubkey));
  if (!add.length) return 0;
  writeAtomic(path, JSON.stringify([...mine, ...add], null, 2), { fs });
  return add.length;
}

/** Set the identity's existing files to mode 600, if they are regular files this user owns. */
export function secureFiles(home, fs = nodeFs) {
  const uid = process.getuid?.();
  let names = OWNED;
  try { names = [...OWNED, ...fs.readdirSync(home).filter((n) => BACKUP.test(n))]; } catch {}
  for (const n of new Set(names)) {
    try {
      const st = fs.lstatSync(join(home, n));
      if (st.isFile() && (uid === undefined || st.uid === uid) && (st.mode & 0o777) !== 0o600) fs.chmodSync(join(home, n), 0o600);
    } catch {}
  }
}
