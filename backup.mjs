// Local backups contain only explicit, non-identity files. Large logs are streamed.
import { createReadStream, createWriteStream } from 'node:fs';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createGzip, createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

const jsonFiles = ['friends.json', 'peer.save.friends.json', 'groups.json', 'profile.json', '.outbox.state.json'];
const logs = ['inbox.jsonl', 'sent.jsonl', 'outbox.jsonl'];
const root = h => join(h, 'backups');
const id = f => f?.pubkey || f?.userid;
async function readJson(p, fallback) { try { const st = await fs.lstat(p); if (!st.isFile()) throw Error(`not a regular file: ${p}`); return JSON.parse(await fs.readFile(p, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; } }
async function write(p, data) { await fs.writeFile(p, data, { mode: 0o600, flag: 'wx' }); }
async function hash(p) { const h = createHash('sha256'); for await (const chunk of createReadStream(p)) h.update(chunk); return h.digest('hex'); }
async function* byteLines(stream) {
  let pending = Buffer.alloc(0);
  for await (const chunk of stream) {
    pending = Buffer.concat([pending, chunk]); let i;
    while ((i = pending.indexOf(10)) !== -1) { yield pending.subarray(0, i).toString('utf8'); pending = pending.subarray(i + 1); }
  }
  if (pending.length) yield pending.toString('utf8');
}
async function countLines(stream) {
  let count = 0, line = 0, uncompressedSize = 0; const badLines = [];
  async function* measured() { for await (const chunk of stream) { uncompressedSize += chunk.length; yield chunk; } }
  for await (const text of byteLines(measured())) { line++; try { JSON.parse(text); count++; } catch { badLines.push(line); } }
  return { count, badLines, uncompressedSize };
}
function validate(name, data) {
  if (['friends.json', 'peer.save.friends.json'].includes(name)) {
    if (!Array.isArray(data) || data.some(x => !x || typeof id(x) !== 'string' || !id(x))) throw Error(`${name}: invalid friends`);
  } else if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error(`${name}: invalid object`);
  if (name === '.outbox.state.json' && (!Number.isInteger(data.cursor) || !Array.isArray(data.queue))) throw Error('invalid waiting orders');
}
async function available(home) { const s = await fs.statfs(home); return { free: Number(s.bavail) * Number(s.bsize), total: Number(s.blocks) * Number(s.bsize) }; }
export async function listBackups(home) {
  let names; try { names = await fs.readdir(root(home)); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const all = [];
  for (const name of names) { if (!/^\d{4}-\d\d-\d\dT[\d-]+Z(?:-[a-f0-9]+)?$/.test(name)) continue; try { const manifest = await checkBackup(home, name); all.push({ name, ...manifest }); } catch {} }
  return all.sort ( (a,b) => b.created.localeCompare(a.created) || b.name.localeCompare(a.name));
}
export async function checkBackup(home, name) {
  if (!/^\d{4}-\d\d-\d\dT[\d-]+Z(?:-[a-f0-9]+)?$/.test(name)) throw Error('invalid backup date');
  const dir = join(root(home), name), m = await readJson(join(dir, 'manifest.json'));
  if (!m || m.version !== 1 || !Number.isFinite(Date.parse(m.created)) || !m.files || typeof m.files !== 'object') throw Error('invalid manifest');
  let friends = 0, messages = 0, size = 0;
  for (const [file, meta] of Object.entries(m.files)) {
    if (![...jsonFiles, 'config.json', 'README', ...logs.map(x => x + '.gz')].includes(file)) throw Error('unexpected file');
    const p = join(dir, file), st = await fs.stat(p); size += st.size;
    if (st.size !== meta.size || await hash(p) !== meta.sha256) throw Error(`${file}: checksum or size mismatch`);
    if (file.endsWith('.json')) { const d = await readJson(p); validate(file, d); if (file === (m.friendFile || 'friends.json')) friends = d.length; }
    if (file.endsWith('.gz')) { const n = await countLines(createReadStream(p).pipe(createGunzip())); if (n.count !== meta.count || JSON.stringify(n.badLines) !== JSON.stringify(meta.badLines ?? []) || (meta.uncompressedSize !== undefined && n.uncompressedSize !== meta.uncompressedSize)) throw Error(`${file}: count mismatch`); if (file === 'inbox.jsonl.gz' || file === 'sent.jsonl.gz') messages += n.count; }
  }
  if (!['friends.json', 'peer.save.friends.json'].includes(m.friendFile) || !m.files[m.friendFile] || !m.files.README || !m.files['inbox.jsonl.gz'] || !m.files['sent.jsonl.gz'] || !m.files['outbox.jsonl.gz'] || friends !== m.friends || messages !== m.messages || size !== m.size) throw Error('manifest counts mismatch');
  return m;
}
export async function prune(home, entries, protect) {
  const keep = new Set(); const daily = new Set(), weekly = new Set();
  const weekOf = b => Math.floor(Date.parse(b.created) / (7 * 86400000));
  for (const b of entries) { const day = b.created.slice(0, 10); if (daily.size < 7 && !daily.has(day)) { daily.add(day); keep.add(b.name); } }
  const dailyWeeks = new Set(entries.filter(b => keep.has(b.name)).map(weekOf));
  for (const b of entries) { const week = weekOf(b); if (!dailyWeeks.has(week) && weekly.size < 4 && !weekly.has(week)) { weekly.add(week); keep.add(b.name); } }
  if (entries[0]) keep.add(entries[0].name);
  if (protect) keep.add(protect);
  for (const b of entries) if (!keep.has(b.name) && b.friends <= entries[0].friends * 2 && b.messages <= entries[0].messages * 2) await fs.rm(join(root(home), b.name), { recursive: true, force: true });
}
export async function withBackupLock(home, fn, token = randomBytes(12).toString('hex')) {
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  const lock = join(home, '.backup.lock'), tmp = join(home, '.backup-lock-' + token);
  await write(tmp, `${process.pid} ${token}`);
  try {
    for (;;) {
      try { await fs.link(tmp, lock); break; }
      catch (e) {
        if (e.code !== 'EEXIST') throw e;
        let content, st;
        try { content = await fs.readFile(lock, 'utf8'); st = await fs.stat(lock); }
        catch (err) { if (err.code === 'ENOENT') continue; throw err; }
        const match = /^(\d+)(?: [a-f0-9]+)?$/.exec(content.trim()), pid = match && Number(match[1]);
        if (!Number.isSafeInteger(pid) || pid <= 0) {
          if (Date.now() - st.mtimeMs < 5000) throw Error('backup lock is being acquired');
        } else {
          try { process.kill(pid, 0); throw Error('backup lock is held'); } catch (err) { if (err.code !== 'ESRCH') throw err; }
        }
        // Avoid unlinking a replacement acquired after the read.
        const now = await fs.stat(lock).catch(err => { if (err.code !== 'ENOENT') throw err; });
        if (now && now.ino === st.ino && now.dev === st.dev) await fs.unlink(lock).catch(err => { if (err.code !== 'ENOENT') throw err; });
      }
    }
    try { return await fn(); } finally { await fs.unlink(lock).catch(() => {}); }
  } finally { await fs.rm(tmp, { force: true }); }
}

export async function checkStartupLock(home) {
  const owner = Number((await fs.readFile(join(home, '.backup.lock'), 'utf8').catch(() => '')).split(' ')[0]);
  if (process.env.MESH_START_LOCK_PARENT && Number(process.env.MESH_START_LOCK_PARENT) === process.ppid && owner === process.ppid) return;
  await withBackupLock(home, async () => {});
}
export async function newestBackupName(home) {
  const names = await fs.readdir(root(home)).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
  return names.filter(n => /^\d{4}-\d\d-\d\dT[\d-]+Z(?:-[a-f0-9]+)?$/.test(n)).sort().reverse()[0];
}

function union(...lists) { const m = new Map(); for (const list of lists) for (const f of list) m.set(id(f), f); return [...m.values()]; }
function merge(older, present) { if (!older || !present || typeof older !== 'object' || typeof present !== 'object' || Array.isArray(older) || Array.isArray(present)) return present; const out = { ...older }; for (const [k,v] of Object.entries(present)) out[k] = k in out ? merge(out[k], v) : v; return out; }
export async function createBackup(home, options = {}) { try { return await withBackupLock(home, () => createBackupLocked(home, options), options.lockToken); } catch (e) { if (options.scheduled && /backup lock is (held|being acquired)/.test(e.message)) return { skipped: e.message }; throw e; } }
async function createBackupLocked(home, { scheduled = false, getSpace = available, protect = null, lockToken } = {}) {
  await fs.mkdir(root(home), { recursive: true, mode: 0o700 });
  for (const n of await fs.readdir(root(home))) if (n.startsWith('.tmp-')) await fs.rm(join(root(home), n), { recursive: true, force: true });
  const space = await getSpace(home); if (space.free < 1_000_000_000) return { skipped: 'less than 1 GB disk space free' };
  const prior = await listBackups(home); if (scheduled && prior[0] && Date.now() - Date.parse(prior[0].created) < 20 * 3600000) return { skipped: 'last good backup is under 20 hours old' };
  const created = new Date().toISOString(), name = created.replace(/[:.]/g, '-') + '-' + randomBytes(3).toString('hex'), dir = join(root(home), '.tmp-' + name + (lockToken ? '-' + lockToken : ''));
  await fs.mkdir(dir, { mode: 0o700 });
  try {
    const files = {}; let friendFile = null, friends = 0, messages = 0, size = 0;
    async function record(file, counts) { const p = join(dir, file), st = await fs.stat(p); files[file] = { size: st.size, sha256: await hash(p), ...(counts ?? {}) }; size += st.size; }
    const friendLists = []; for (const file of ['friends.json', 'peer.save.friends.json']) { const d = await readJson(join(home, file), null); if (d !== null) { validate(file, d); friendLists.push(d); } }
    const combinedFriends = union(...friendLists);
    for (const file of jsonFiles) { let data = await readJson(join(home, file), null); if (data === null) continue; if (file === 'friends.json' || file === 'peer.save.friends.json') data = combinedFriends; validate(file, data); await write(join(dir, file), JSON.stringify(data, null, 2) + '\n'); await record(file); if (file === 'peer.save.friends.json' || (file === 'friends.json' && !friendFile)) { friendFile = file; friends = data.length; } }
    if (!friendFile) throw Error('friend list is missing');
    // An allowlist avoids copying unknown credentials, nested secrets, URLs, and public keys.
    const config = await readJson(join(home, 'config.json'), null);
    if (config !== null) { validate('config.json', config); const safe = {}; for (const k of ['tcpOnlyBootstrap']) if (typeof config[k] === 'boolean') safe[k] = config[k]; await write(join(dir, 'config.json'), JSON.stringify(safe, null, 2) + '\n'); await record('config.json'); }
    await write(join(dir, 'README'), 'Identity keys, tokens and config secrets are not included. Received files are not included.\n'); await record('README');
    for (const file of logs) {
      const src = join(home, file), dst = join(dir, file + '.gz'); let st; try { st = await fs.lstat(src); if (!st.isFile()) throw Error(`not a regular file: ${src}`); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      const end = st?.size || 0;
      if (end) await pipeline(createReadStream(src, { end: end - 1 }), createGzip(), createWriteStream(dst, { mode: 0o600, flags: 'wx' }));
      else await pipeline(Readable.from([]), createGzip(), createWriteStream(dst, { mode: 0o600, flags: 'wx' })).catch(e => { throw e; });
      const n = await countLines(createReadStream(dst).pipe(createGunzip())); await record(file + '.gz', n); if (file !== 'outbox.jsonl') messages += n.count;
    }
    const m = { version: 1, created, friendFile, friends, messages, size, files }; await write(join(dir, 'manifest.json'), JSON.stringify(m, null, 2) + '\n');
    const used = (await fs.stat(join(dir, 'manifest.json'))).size + size; if (space.free - used < 1_000_000_000 || (await getSpace(home)).free < 1_000_000_000) { await fs.rm(dir, { recursive: true, force: true }); return { skipped: 'less than 1 GB disk space free' }; }
    await fs.rename(dir, join(root(home), name)); await checkBackup(home, name); await prune(home, await listBackups(home), protect); return { name, ...m };
  } catch (e) { await fs.rm(dir, { recursive: true, force: true }); await fs.rm(join(root(home), name), { recursive: true, force: true }); throw e; }
}
function canonical(x) { if (Array.isArray(x)) return x.map(canonical); if (x && typeof x === 'object') return Object.fromEntries(Object.keys(x).sort().map(k => [k, canonical(x[k])])); return x; }
const lineKey = l => JSON.stringify(canonical(JSON.parse(l)));
async function atomic(p, data) { const tmp = p + '.restore-' + randomBytes(4).toString('hex'); try { await write(tmp, data); await fs.rename(tmp, p); } finally { await fs.rm(tmp, { force: true }); } }
export async function restoreBackup(home, name, options = {}) { return withBackupLock(home, () => restoreBackupLocked(home, name, options)); }
async function restoreBackupLocked(home, name, { all = false, friendsOnly = false, getSpace = available, assertStopped = async () => {} } = {}) {
  await assertStopped();
  const m = await checkBackup(home, name), dir = join(root(home), name);
  // Copy every allowed present file verbatim, even if it is damaged.
  const snapshot = '.raw-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(3).toString('hex');
  const rawRoot = join(home, 'restore-raw'), stage = join(rawRoot, '.tmp-' + snapshot), raw = join(rawRoot, snapshot);
  let needed = 0; const copies = [];
  for (const f of [...jsonFiles, ...logs]) { try { const st = await fs.lstat(join(home, f)); if (!st.isFile()) throw Error(`not a regular file: ${f}`); needed += st.size; copies.push(f); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
  // Bound all output before changing the present state, including decompressed logs.
  for (const [f, meta] of Object.entries(m.files)) { if (f.endsWith('.gz')) needed += meta.uncompressedSize ?? (await countLines(createReadStream(join(dir, f)).pipe(createGunzip()))).uncompressedSize; else needed += meta.size; }
  if ((await getSpace(home)).free < needed + 200_000_000) throw Error('not enough disk space for restore');
  await fs.mkdir(rawRoot, { recursive: true, mode: 0o700 }); await fs.chmod(rawRoot, 0o700);
  await fs.mkdir(stage, { mode: 0o700 });
  try { for (const f of copies) { await fs.copyFile(join(home, f), join(stage, f)); await fs.chmod(join(stage, f), 0o600); } await fs.rename(stage, raw); const snapshots = await Promise.all((await fs.readdir(rawRoot)).filter(n => n.startsWith('.raw-') && n !== snapshot).map(async n => ({ name: n, time: (await fs.stat(join(rawRoot, n))).mtimeMs }))); snapshots.sort((a, b) => b.time - a.time || b.name.localeCompare(a.name)); for (const n of snapshots.slice(2).map(x => x.name)) await fs.rm(join(rawRoot, n), { recursive: true, force: true }); } catch (e) { await fs.rm(stage, { recursive: true, force: true }); throw e; }
  const safeRead = async (p, fallback) => { try { return await readJson(p, fallback); } catch { return fallback; } };
  const file = 'peer.save.friends.json', saved = union(...await Promise.all(['friends.json', file].filter(f => m.files[f]).map(f => readJson(join(dir, f)))));
  const presentLists = []; let peerValid = false; for (const f of ['friends.json', file]) { try { const d = await readJson(join(home, f)); validate(f, d); presentLists.push(d); if (f === file) peerValid = true; } catch {} }
  const current = union(...presentLists), have = new Set(current.map(id)), missing = saved.filter(f => !have.has(id(f)));
  if (all || (!peerValid && current.length)) await atomic(join(home, file), JSON.stringify(all ? union(saved, current) : current, null, 2) + '\n');
  if (!friendsOnly) {
    for (const f of ['groups.json', 'profile.json', 'config.json']) if (m.files[f]) { const older = await readJson(join(dir, f)); let present = await safeRead(join(home, f), {}); try { validate(f, present); } catch { present = {}; } const merged = merge(older, present); if (f === 'config.json') { const changes = {}; for (const k of Object.keys(older)) if (JSON.stringify(present[k]) !== JSON.stringify(merged[k])) changes[k] = Object.hasOwn(present, k) ? { oldValue: present[k] } : { missing: true }; if (Object.keys(changes).length) await write(join(raw, 'config-changes.json'), JSON.stringify(changes, null, 2) + '\n'); } await atomic(join(home, f), JSON.stringify(merged, null, 2) + '\n'); }
    for (const f of ['inbox.jsonl', 'sent.jsonl']) {
      const path = join(home, f), existing = new Set(); let currentText = await fs.readFile(path, 'utf8').catch(e => { if (e.code === 'ENOENT') return ''; throw e; });
      const end = currentText.lastIndexOf('\n') + 1, tail = currentText.slice(end); currentText = currentText.slice(0, end);
      // The raw snapshot quarantines the incomplete tail and damaged complete lines.
      const valid = []; for (const l of currentText.split('\n')) if (l.trim()) { try { existing.add(lineKey(l)); valid.push(l); } catch {} }
      for await (const l of byteLines(createReadStream(join(dir, f + '.gz')).pipe(createGunzip()))) if (l.trim()) { try { const key = lineKey(l); if (!existing.has(key)) { existing.add(key); valid.push(l); } } catch {} }
      if (tail || valid.join('\n') + (valid.length ? '\n' : '') !== currentText) await atomic(path, valid.join('\n') + (valid.length ? '\n' : ''));
    }
  }
  return { before: snapshot, missing: missing.map(x => ({ id: id(x), name: x.name || '' })), added: all ? missing.length : 0 };
}
