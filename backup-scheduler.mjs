import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { createBackup, listBackups } from './backup.mjs';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

if (!isMainThread && workerData?.meshBackupWorker === true) {
  try { const result = workerData.action === 'list' ? (await listBackups(workerData.home))[0] ?? null : await createBackup(workerData.home, { scheduled: true, lockToken: workerData.token }); parentPort.postMessage({ result }); }
  catch (e) { parentPort.postMessage({ error: e.message }); }
}

export function scheduleBackups({ home, log, firstMs = 600000, intervalMs = 86400000, stopTimeoutMs = 5000, workerFactory = (url, options) => new Worker(url, options) }) {
  let latest = null, current = null, warned = false, stopped = false;
  const workers = new Set();
  function compare() { if (latest?.friends > 0 && current !== null && current * 2 < latest.friends && !warned) { warned = true; log(`WARNING: friends fell from ${latest.friends} to ${current}. Check mesh backup list; restore with mesh backup restore ${latest.name} --all (daemon stopped). No automatic restore.`); } }
  function run(action) {
    if (stopped || (action === 'backup' && [...workers].some(x => x.action === 'backup'))) return;
    const token = randomBytes(12).toString('hex'); const w = workerFactory(new URL(import.meta.url), { workerData: { home, action, token, meshBackupWorker: true } }); w.action = action; w.token = token; workers.add(w);
    let responded = false;
    w.on('message', ({ result, error }) => { responded = true; if (error) log(`backup failed: ${error}`); else if (action === 'list') { latest = result; compare(); } else if (result?.skipped) { if (!result.skipped.includes('under 20 hours')) log(`backup skipped: ${result.skipped}`); } else if (result) { latest = result; warned = false; log(`backup saved: ${result.name}`); compare(); } });
    w.on('error', e => { responded = true; log(`backup failed: ${e.message}`); });
    w.on('exit', code => { workers.delete(w); if (!responded && code && !stopped) log(`backup failed: worker exited ${code}`); });
  }
  run('list');
  const first = setTimeout(() => { run('backup'); periodic = setInterval(() => run('backup'), intervalMs); periodic.unref(); }, firstMs); first.unref(); let periodic;
  let stopPromise;
  return { observeFriends(n) { current = n; compare(); }, stop() {
    if (stopPromise) return stopPromise;
    stopped = true; clearTimeout(first); clearInterval(periodic);
    stopPromise = (async () => {
      const active = [...workers]; if (!active.length) return;
      let timer; await Promise.race([Promise.all(active.map(w => new Promise(resolve => w.once('exit', resolve)))), new Promise(resolve => { timer = setTimeout(resolve, stopTimeoutMs); })]); clearTimeout(timer);
      for (const w of active) if (workers.has(w)) {
        await w.terminate();
        if (w.action !== 'backup') continue;
        const lock = join(home, '.backup.lock');
        if (await fs.readFile(lock, 'utf8').catch(() => '') === `${process.pid} ${w.token}`) await fs.rm(lock, { force: true });
        await fs.rm(join(home, '.backup-lock-' + w.token), { force: true });
        const dir = join(home, 'backups');
        for (const name of await fs.readdir(dir).catch(e => { if (e.code === 'ENOENT') return []; throw e; })) if (name.startsWith('.tmp-') && name.endsWith('-' + w.token)) await fs.rm(join(dir, name), { recursive: true, force: true });
      }
    })(); return stopPromise;
  } };
}
