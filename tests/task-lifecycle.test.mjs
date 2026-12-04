import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { atomicWrite, findTaskArchive, allocateRun } from '../lib/archive.mjs';
import { withTaskOperation } from '../lib/task-lifecycle.mjs';

test('parallel operations block finalization and release their leases even on error', async t => {
  const task = await fs.mkdtemp(path.join(os.tmpdir(), 'luz-task-lifecycle-'));
  t.after(() => fs.rm(task, { recursive: true, force: true }));
  await atomicWrite(path.join(task, 'raw/luz-task.json'), { schema_version: 1, kind: 'task_archive', delivery_layout: 'task_folder_v2' });
  const script = fileURLToPath(new URL('../scripts/crawl_retention.py', import.meta.url));
  await withTaskOperation(task, async () => {
    await Promise.all(Array.from({ length: 6 }, (_, index) => withTaskOperation(task, () => atomicWrite(path.join(task, `raw/${index}.json`), { index }))));
    const { stdout } = await promisify(execFile)('python', ['-X', 'utf8', script, task, '--attempt'], { windowsHide: true });
    const result = JSON.parse(stdout);
    assert.equal(result.status, 'pending');
    assert.match(result.reason, /操作|锁/);
  });
  await assert.rejects(withTaskOperation(task, () => { throw new Error('fixture failure'); }), /fixture failure/);
  assert.deepEqual(await fs.readdir(path.join(task, '.operations')), []);
});

test('completed task journal blocks all atomic writes and recapture allocation', async t => {
  const task = await fs.mkdtemp(path.join(os.tmpdir(), 'luz-finalized-'));
  t.after(() => fs.rm(task, { recursive: true, force: true }));
  await fs.writeFile(path.join(task, 'luz-task.json'), JSON.stringify({ schema_version: 1, kind: 'task_archive', delivery_layout: 'conclusion_only_v1', retention: { status: 'finalized' } }));
  assert.equal((await findTaskArchive(task)).layout, 'conclusion_only_v1');
  await assert.rejects(atomicWrite(path.join(task, 'raw/reopened.json'), {}), /finalized/);
  await assert.rejects(allocateRun(task, 'https://example.org/'), /finalized/);
  await assert.rejects(withTaskOperation(task, () => {}), /finalized/);
  assert.deepEqual(await fs.readdir(task), ['luz-task.json']);
});
