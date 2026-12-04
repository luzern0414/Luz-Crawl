import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const LOCK = '.retention.lock';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// This small lock is shared with crawl_retention.py. Operation leases survive a
// process crash so cleanup never assumes that an interrupted job is finished.
async function taskFor(directory) {
  for (let current = path.resolve(directory); ; current = path.dirname(current)) {
    for (const name of ['luz-task.json', 'raw/luz-task.json']) {
      try {
        const value = JSON.parse(await fs.readFile(path.join(current, name), 'utf8'));
        if (value.kind === 'task_archive') {
          const root = name === 'luz-task.json' && value.delivery_layout === 'task_folder_v2' && path.basename(current) === 'raw' ? path.dirname(current) : current;
          return { root, value };
        }
      } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; }
    }
    if (current === path.dirname(current)) return null;
  }
}

export async function assertTaskWritable(directory) {
  const task = await taskFor(directory);
  if (!task) return null;
  // Prefer the root journal while raw/ still exists during a partial cleanup.
  let final = task.value;
  try { final = JSON.parse(await fs.readFile(path.join(task.root, 'luz-task.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (final.retention) throw new Error('Crawl task is finalized or finalizing; use begin --new for new research.');
  for (let attempt = 0; attempt < 100; attempt++) {
    try { await fs.access(path.join(task.root, LOCK)); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      try {
        const value = JSON.parse(await fs.readFile(path.join(task.root, 'luz-task.json'), 'utf8'));
        if (value.retention) throw new Error('Crawl task is finalized or finalizing; use begin --new.');
      } catch (failure) { if (failure.code !== 'ENOENT') throw failure; }
      return task;
    }
    await pause(25);
  }
  throw new Error('Crawl task is being finalized; retry after finalization finishes.');
}

export async function withTaskOperation(directory, action) {
  const task = await assertTaskWritable(directory);
  if (!task) return action();
  const lock = path.join(task.root, LOCK);
  let handle;
  for (let attempt = 0; !handle; attempt++) {
    try { handle = await fs.open(lock, 'wx'); }
    catch (error) {
      if (error.code !== 'EEXIST' || attempt >= 100) throw new Error(`Crawl task lifecycle lock is busy: ${error.code}`);
      await pause(25);
    }
  }
  const lease = path.join(task.root, '.operations', randomUUID() + '.json');
  try {
    // The exclusive lock closes the gap between the writable check and lease.
    try {
      const marker = JSON.parse(await fs.readFile(path.join(task.root, 'luz-task.json'), 'utf8'));
      if (marker.retention) throw new Error('Crawl task is finalized; use begin --new.');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await fs.mkdir(path.dirname(lease), { recursive: true });
    await fs.writeFile(lease, JSON.stringify({ pid: process.pid }), { flag: 'wx' });
  } finally { await handle.close(); await fs.unlink(lock); }
  try { return await action(); }
  finally { await fs.unlink(lease); }
}
