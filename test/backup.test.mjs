import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createBackup, checkBackup, listBackups, restoreBackup, prune, withBackupLock } from '../backup.mjs';
import { scheduleBackups } from '../backup-scheduler.mjs';
import { gunzipSync } from 'node:zlib';
import { createNode } from '../node.mjs';

async function home(t) { const h = await mkdtemp(join(tmpdir(), 'mesh-backup-test-')); t.after(() => rm(h, { recursive: true, force: true })); return h; }
const put = (h, f, x) => writeFile(join(h, f), typeof x === 'string' ? x : JSON.stringify(x));
const ample = async () => ({ free: 20e9, total: 100e9 });
const friends = [{ pubkey: 'fake-alfa', name: 'Alfa' }, { pubkey: 'fake-beta', name: 'Beta' }];

test('backup verifies, strips secrets, uses private permissions, and restores conservatively', async t => {
  const h = await home(t); await put(h, 'friends.json', friends); await put(h, 'peer.save.friends.json', friends);
  await put(h, 'config.json', { tcpOnlyBootstrap: true, token: 'fake-secret', nested: { privateKey: 'fake-key' } });
  await put(h, 'groups.json', { 'fake-alfa': { how: 'cgp1' } }); await put(h, 'inbox.jsonl', '{"text":"hello"}\n'); await put(h, 'sent.jsonl', '{"text":"sent"}\n');
  await put(h, '.outbox.state.json', { cursor: 0, queue: [] });
  const b = await createBackup(h, { getSpace: ample }); assert.ok(b.name, b.skipped); assert.equal(b.friends, 2); assert.equal(b.messages, 2);
  const dir = join(h, 'backups', b.name); assert.equal((await stat(dir)).mode & 0o777, 0o700);
  for (const f of await readdir(dir)) assert.equal((await stat(join(dir, f))).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'config.json'))), { tcpOnlyBootstrap: true });
  assert.equal((await checkBackup(h, b.name)).friends, 2); assert.equal((await createBackup(h, { scheduled: true, getSpace: ample })).skipped, 'last good backup is under 20 hours old');
  await put(h, 'peer.save.friends.json', [friends[0]]); await put(h, 'friends.json', [friends[0]]); await put(h, 'inbox.jsonl', '{ "text": "hello" }\n{"text":"new"}');
  let result = await restoreBackup(h, b.name, { getSpace: ample }); const firstSnapshot = result.before; assert.equal(result.missing[0].id, 'fake-beta'); assert.equal(result.added, 0);
  result = await restoreBackup(h, b.name, { all: true, friendsOnly: true, getSpace: ample }); assert.equal(result.added, 1);
  assert.equal(JSON.parse(await readFile(join(h, 'peer.save.friends.json'))).length, 2);
  assert.equal((await readFile(join(h, 'inbox.jsonl'), 'utf8')).trim().split('\n').length, 1); assert.match(await readFile(join(h, 'restore-raw', firstSnapshot, 'inbox.jsonl'), 'utf8'), /new/);
  await writeFile(join(dir, 'inbox.jsonl.gz'), 'bad'); await assert.rejects(checkBackup(h, b.name)); assert.ok(!(await listBackups(h)).some(x => x.name === b.name));
});

test('invalid data fails without leaving a backup', async t => { const h = await home(t); await put(h, 'friends.json', 'broken'); await assert.rejects(createBackup(h, { getSpace: ample })); assert.deepEqual(await readdir(join(h, 'backups')), []); });

test('worker reports a sudden loss once', async t => {
 const h = await home(t); await put(h, 'friends.json', friends); const b = await createBackup(h, { getSpace: ample }); assert.ok(b.name, b.skipped);
 const messages = []; const scheduler = scheduleBackups({ home: h, log: x => messages.push(x), firstMs: 100, intervalMs: 10000 }); t.after(() => scheduler.stop());
 scheduler.observeFriends(0); await new Promise(r => setTimeout(r, 800)); scheduler.observeFriends(0); assert.equal(messages.filter(x => x.includes('WARNING')).length, 1);
});

test('CLI refuses restore while a fake daemon holds the home', async t => { const h = await home(t); await put(h, 'peerd.pid', String(process.pid)); const p = spawnSync(process.execPath, ['mesh', 'backup', 'restore', '2026-01-01T00-00-00-000Z'], { cwd: process.cwd(), env: { ...process.env, DECENT_PEER_HOME: h }, encoding: 'utf8' }); assert.notEqual(p.status, 0); assert.match(p.stderr, /stop the daemon/); });


test('low disk space skips without writing a backup', async t => { const h = await home(t); await put(h, 'friends.json', friends); const result = await createBackup(h, { getSpace: async () => ({ free: 900e6, total: 100e9 }) }); assert.match(result.skipped, /disk space/); assert.deepEqual(await readdir(join(h, 'backups')), []); });

test('fake loopback service stays responsive while scheduled backup runs', { skip: process.env.MESH_TEST_PORT !== '1' }, async t => {
  const { createServer, connect } = await import('node:net'); const h = await home(t); await put(h, 'friends.json', friends);
  const server = createServer(socket => socket.end('ok')); await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); }); t.after(() => server.close());
  const scheduler = scheduleBackups({ home: h, log: () => {}, firstMs: 10 }); t.after(() => scheduler.stop());
  const response = await new Promise((resolve, reject) => { const socket = connect(server.address().port, '127.0.0.1'); let data = ''; socket.on('data', chunk => data += chunk); socket.on('end', () => resolve(data)); socket.on('error', reject); }); assert.equal(response, 'ok');
});


test('retention protects daily weeks and large message losses', async t => {
 const h = await home(t); const entries = [
  { name: 'new', created: '2026-12-30T12:00:00Z', friends: 2, messages: 1 },
  { name: 'good', created: '2026-12-30T08:00:00Z', friends: 2, messages: 10 },
  { name: 'old', created: '2026-12-30T07:00:00Z', friends: 2, messages: 1 },
 ];
 const { mkdir } = await import('node:fs/promises'); for (const e of entries) await mkdir(join(h, 'backups', e.name), { recursive: true });
 await prune(h, entries); assert.deepEqual((await readdir(join(h, 'backups'))).sort(), ['good', 'new']);
});

test('CLI check rejects corrupt newest directory', async t => {
 const h = await home(t); await put(h, 'friends.json', friends); await createBackup(h, { getSpace: ample });
 const { mkdir } = await import('node:fs/promises'); await mkdir(join(h, 'backups', '2099-01-01T00-00-00-000Z'));
 const p = spawnSync(process.execPath, ['mesh', 'backup', 'check'], { cwd: process.cwd(), env: { ...process.env, DECENT_PEER_HOME: h }, encoding: 'utf8' }); assert.notEqual(p.status, 0);
});

test('cut logs and damaged state are preserved during restore', async t => {
 const h = await home(t); await put(h, 'friends.json', friends); await put(h, 'inbox.jsonl', '{"n":1}\n{"partial":');
 const b = await createBackup(h, { getSpace: ample }); assert.equal(b.messages, 1);
 await put(h, 'friends.json', 'damaged'); await put(h, 'groups.json', '{');
 const r = await restoreBackup(h, b.name, { all: true, getSpace: ample }); assert.equal(await readFile(join(h, 'restore-raw', r.before, 'friends.json'), 'utf8'), 'damaged'); assert.match(await readFile(join(h, 'restore-raw', r.before, 'inbox.jsonl'), 'utf8'), /partial/); assert.equal(await readFile(join(h, 'inbox.jsonl'), 'utf8'), '{"n":1}\n');
});

test('lock excludes concurrent work and takes over dead pid', async t => {
 const h = await home(t); await put(h, '.backup.lock', '99999999'); await withBackupLock(h, async () => { await assert.rejects(withBackupLock(h, async () => {}), /lock/); }); assert.ok(!(await readdir(h)).includes('.backup.lock'));
});

test('backup reserves one GB and restore reserves 200 MB', async t => {
 const h = await home(t); await put(h, 'friends.json', friends); const b = await createBackup(h, { getSpace: async () => ({ free: 2e9, total: 100e9 }) }); assert.ok(b.name);
 const skipped = await createBackup(h, { getSpace: async () => ({ free: 1e9 + 1, total: 100e9 }) }); assert.match(skipped.skipped, /disk space/);
 const rawSize = (await stat(join(h, 'friends.json'))).size; const needed = rawSize + Object.values(b.files).reduce((n, m) => n + (m.uncompressedSize ?? m.size), 0) + 200_000_000;
 await assert.rejects(restoreBackup(h, b.name, { getSpace: async () => ({ free: needed - 1 }) }), /disk space/);
 await restoreBackup(h, b.name, { getSpace: async () => ({ free: needed }) });
});

test('friend lists are combined and nested groups merge', async t => {
 const h = await home(t); await put(h, 'friends.json', [friends[0]]); await put(h, 'peer.save.friends.json', [friends[1]]); await put(h, 'groups.json', { group: { older: 1, shared: 'old' } }); const b = await createBackup(h, { getSpace: ample }); assert.equal(b.friends, 2);
 await put(h, 'friends.json', [friends[0], { pubkey: 'fake-new' }]); await put(h, 'peer.save.friends.json', []); await put(h, 'groups.json', { group: { newer: 2, shared: 'new' } }); await restoreBackup(h, b.name, { all: true, getSpace: ample });
 assert.equal(JSON.parse(await readFile(join(h, 'peer.save.friends.json'))).length, 3); assert.deepEqual(JSON.parse(await readFile(join(h, 'groups.json'))), { group: { older: 1, newer: 2, shared: 'new' } });
});


test('byte-delimited logs preserve separators, damage and partial tails', async t => {
 const h = await home(t); await put(h, 'friends.json', friends);
 const first = JSON.stringify({ text: 'a\u2028b\u2029c\u0085d\re' });
 const source = first + '\n' + '{bad' + '\n' + JSON.stringify({ text: 'last' }) + '\n' + '{"text":"a\rb"}' + '\n' + 'tail';
 await put(h, 'inbox.jsonl', source); const b = await createBackup(h, { getSpace: ample });
 const meta = b.files['inbox.jsonl.gz']; assert.equal(meta.count, 2); assert.deepEqual(meta.badLines, [2, 4, 5]); assert.equal(meta.uncompressedSize, Buffer.byteLength(source));
 assert.equal(gunzipSync(await readFile(join(h, 'backups', b.name, 'inbox.jsonl.gz'))).toString(), source);
 assert.deepEqual((await checkBackup(h, b.name)).files['inbox.jsonl.gz'].badLines, [2, 4, 5]);
 const p = spawnSync(process.execPath, ['mesh', 'backup', 'check', b.name], { cwd: process.cwd(), env: { ...process.env, DECENT_PEER_HOME: h }, encoding: 'utf8' }); assert.equal(p.status, 0); assert.match(p.stdout, /inbox.jsonl.gz: bad lines 2, 4, 5/);
 await put(h, 'inbox.jsonl', ''); await restoreBackup(h, b.name, { getSpace: ample }); assert.equal(await readFile(join(h, 'inbox.jsonl'), 'utf8'), first + '\n' + JSON.stringify({ text: 'last' }) + '\n');
});

test('startup paths refuse a held lock and scheduled backup skips', async t => {
 const h = await home(t); await put(h, 'friends.json', friends); await put(h, '.backup.lock', String(process.pid));
 assert.match((await createBackup(h, { scheduled: true, getSpace: ample })).skipped, /lock/);
 const node = createNode({ home: h, name: 'fake', log: () => {} }); await assert.rejects(node.start(), /backup lock is held/);
 for (const [file, args, extra] of [['mesh', ['start'], {}], ['peerd.mjs', [], {}], ['session-client.mjs', [], { MESH_VIA: 'https://example.invalid' }]]) {
  const p = spawnSync(process.execPath, [file, ...args], { cwd: process.cwd(), env: { ...process.env, DECENT_PEER_HOME: h, ...extra }, encoding: 'utf8' }); assert.notEqual(p.status, 0, file); assert.match(p.stderr + p.stdout, /backup lock is held/, file);
 }
});

test('restore raw snapshots are private, exclude config secrets, and retain three', async t => {
 const h = await home(t); await put(h, 'friends.json', friends); await put(h, 'config.json', { tcpOnlyBootstrap: true, token: 'fake-secret' }); const b = await createBackup(h, { getSpace: ample });
 await put(h, 'config.json', { token: 'fake-secret' }); let r;
 r = await restoreBackup(h, b.name, { getSpace: ample }); assert.deepEqual(JSON.parse(await readFile(join(h, 'restore-raw', r.before, 'config-changes.json'))), { tcpOnlyBootstrap: { missing: true } });
 for (let i = 0; i < 3; i++) r = await restoreBackup(h, b.name, { getSpace: ample });
 const root = join(h, 'restore-raw'), names = await readdir(root); assert.equal(names.length, 3); assert.equal((await stat(root)).mode & 0o777, 0o700);
 for (const n of names) { assert.equal((await stat(join(root, n))).mode & 0o777, 0o700); for (const f of await readdir(join(root, n))) { assert.equal((await stat(join(root, n, f))).mode & 0o777, 0o600); assert.doesNotMatch(await readFile(join(root, n, f), 'utf8'), /fake-secret/); assert.notEqual(f, 'config.json'); } }
 assert.ok(names.includes(r.before));
});

test('stale invalid locks are removed and fresh invalid locks remain', async t => {
 const { utimes } = await import('node:fs/promises'); const h = await home(t); const lock = join(h, '.backup.lock'); await put(h, '.backup.lock', '');
 await assert.rejects(withBackupLock(h, async () => {}), /being acquired/); const old = new Date(Date.now() - 10000); await utimes(lock, old, old);
 await withBackupLock(h, async () => { assert.match(await readFile(lock, 'utf8'), /^\d+ [a-f0-9]+$/); }); assert.ok(!(await readdir(h)).some(x => x.startsWith('.backup-lock')));
});

test('restore repairs an invalid peer friend list without adding missing friends', async t => {
 const h = await home(t); await put(h, 'friends.json', friends); const b = await createBackup(h, { getSpace: ample }); await put(h, 'friends.json', [friends[0]]); await put(h, 'peer.save.friends.json', '{');
 const r = await restoreBackup(h, b.name, { getSpace: ample }); assert.equal(r.added, 0); assert.equal(r.missing.length, 1); assert.deepEqual(JSON.parse(await readFile(join(h, 'peer.save.friends.json'))), [friends[0]]);
});

test('scheduler waits for workers and cleans up a timed-out backup', async t => {
 const { EventEmitter } = await import('node:events'); const { mkdir } = await import('node:fs/promises'); const h = await home(t); const started = []; let ready;
 const launched = new Promise(resolve => { ready = resolve; });
 const scheduler = scheduleBackups({ home: h, log: () => {}, firstMs: 1, stopTimeoutMs: 30, workerFactory: (_url, { workerData }) => {
  const w = new EventEmitter(); w.terminate = async () => { w.emit('exit', 1); }; started.push(w);
  if (workerData.action === 'list') queueMicrotask(() => w.emit('exit', 0)); else (async () => { await mkdir(join(h, 'backups', '.tmp-fake-' + workerData.token), { recursive: true }); await put(h, '.backup.lock', `${process.pid} ${workerData.token}`); await put(h, '.backup-lock-' + workerData.token, 'temp'); ready(); })(); return w;
 } });
 await launched; const start = Date.now(); await scheduler.stop(); assert.ok(Date.now() - start >= 20); assert.deepEqual(await readdir(join(h, 'backups')), []); assert.ok(!(await readdir(h)).includes('.backup.lock')); assert.equal(started.length, 2);
});
