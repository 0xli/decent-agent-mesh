import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachTextReceiver } from '../node.mjs';
import { textKey } from '../inbox-dedup.mjs';

function fake(t) {
  const home = mkdtempSync(join(tmpdir(), 'mesh-inbox-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const connect = () => { let receive; attachTextReceiver({ home, peer: { onText: f => { receive = f; } }, log: () => {} }); return receive; };
  const rows = () => { try { return readFileSync(join(home, 'inbox.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch { return []; } };
  return { home, connect, rows };
}
const msg = (text, extra = {}) => ({ pubkey: 'fake-alfa', text, ...extra });

test('yes after 11 minutes and a group answer after an hour arrive', async t => {
  const h = fake(t); const now = Date.now; let time = now(); Date.now = () => time; t.after(() => { Date.now = now; });
  const recv = h.connect(); await recv(msg('yes')); time += 11 * 60_000; await recv(msg('yes'));
  await recv(msg('group answer', { pubkey: 'fake-group' })); time += 60 * 60_000;
  await recv(msg('group answer', { pubkey: 'fake-group' }));
  assert.deepEqual(h.rows().map(x => x.text), ['yes', 'yes', 'group answer', 'group answer']);
});

test('failed inbox write is not seen; IDs and recovery survive restart', async t => {
  const h = fake(t), path = join(h.home, 'inbox.jsonl'); mkdirSync(path); let recv = h.connect();
  const m = msg('hello', { via: 'offline', offlineId: 'fake-offline-1' });
  await assert.rejects(async () => recv(m)); rmSync(path, { recursive: true }); await recv(m); await recv(m);
  rmSync(join(h.home, '.inbox.seen')); recv = h.connect(); await recv(m); assert.equal(h.rows().length, 1);
  await recv(msg('other', { deliveryId: 'fake-delivery' }));
  await recv(msg('changed', { deliveryId: 'fake-delivery' })); assert.equal(h.rows().length, 2);
});

test('old replay admits at most one across restart and extends the quiet period', async t => {
  const h = fake(t); const now = Date.now; let time = now(); Date.now = () => time; t.after(() => { Date.now = now; });
  const history = Object.fromEntries(Array.from({ length: 31 }, (_, i) => [textKey('fake-alfa', `old ${i}`), time - 60 * 60_000]));
  writeFileSync(join(h.home, '.inbox.seen'), JSON.stringify(history));
  let recv = h.connect();
  for (let i = 0; i < 30; i++) { if (i === 15) recv = h.connect(); await recv(msg(`old ${i}`)); time += 100; }
  assert.equal(h.rows().length, 1);
  time += 10_000; await recv(msg('old 30')); assert.equal(h.rows().length, 2);
});

test('same text within ten minutes drops even with different IDs', async t => {
  const h = fake(t), recv = h.connect();
  await recv(msg('yes', { deliveryId: 'fake-one' })); await recv(msg('yes', { deliveryId: 'fake-two' }));
  assert.equal(h.rows().length, 1);
});

test('fake loopback delivers a network double once', { skip: process.env.MESH_TEST_PORT !== '1' }, async t => {
  const { createServer, connect } = await import('node:net');
  const h = fake(t), recv = h.connect(), pending = [];
  const server = createServer(socket => {
    let input = ''; socket.on('data', chunk => { input += chunk; });
    socket.on('end', () => {
      for (const line of input.trim().split('\n')) pending.push(recv(JSON.parse(line)));
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.close());
  await new Promise((resolve, reject) => {
    const socket = connect(server.address().port, '127.0.0.1'); socket.on('error', reject);
    socket.on('close', resolve); socket.end(`${JSON.stringify(msg('hi'))}\n${JSON.stringify(msg('hi'))}\n`);
  });
  await Promise.all(pending); assert.equal(h.rows().length, 1);
});
