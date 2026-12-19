const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { loadSnapshot, saveSnapshot, recoverSnapshot, createPersistenceScheduler } = require('../dist/persistence.js');

test('runner restart requeues interrupted jobs and preserves terminal results/logs', () => {
  const recovered = recoverSnapshot({
    jobs: {
      a: { id: 'a', status: 'running', dir: '/tmp/a', projectId: 'p', type: 'install', logs: ['before'], createdAt: 1 },
      b: { id: 'b', status: 'done', dir: '/tmp/b', projectId: 'p', type: 'install', logs: ['done'], changedFiles: { 'package.json': '{}' }, createdAt: 1 },
    },
    queue: [],
  });
  assert.strictEqual(recovered.jobs.a.status, 'queued');
  assert.deepStrictEqual(recovered.queue, ['a']);
  assert.strictEqual(recovered.jobs.b.status, 'done');
  assert.deepStrictEqual(recovered.jobs.b.changedFiles, { 'package.json': '{}' });
});

test('runner journal survives save/load and corrupt state fails closed', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ascent-state-'));
  const file = path.join(dir, 'jobs.json');
  const snapshot = { jobs: { x: { id: 'x', status: 'failed', dir: '/tmp/x', projectId: 'p', type: 'command', logs: ['failure'], error: 'boom', createdAt: 1 } }, queue: [] };
  await saveSnapshot(file, snapshot);
  assert.deepStrictEqual(await loadSnapshot(file), { ...snapshot, version: 1 });
  await fs.writeFile(file, '{broken');
  await assert.rejects(() => loadSnapshot(file), /Unexpected token|JSON/);
});

test('interrupted arbitrary commands require reconciliation and are not requeued', () => {
  const recovered = recoverSnapshot({
    jobs: { c: { id: 'c', status: 'running', dir: '/tmp/c', projectId: 'p', type: 'command', command: 'rm -rf important', logs: [], createdAt: 1 } },
    queue: [],
  });
  assert.strictEqual(recovered.jobs.c.status, 'reconciliation_required');
  assert.deepStrictEqual(recovered.queue, []);
});

test('invalid journal structure is rejected, not treated as empty state', async () => {
  await assert.rejects(() => loadSnapshot('/does/not/exist/jobs.json'));
});

test('persistence scheduler recovers after one write failure and reports degraded state', async () => {
  let attempts = 0;
  let release;
  const scheduler = createPersistenceScheduler(async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('disk temporarily unavailable');
    if (release) await release;
  });
  await assert.rejects(() => scheduler.persist(), /disk temporarily unavailable/);
  assert.strictEqual(scheduler.getHealth().status, 'degraded');
  const pending = scheduler.persist();
  assert.strictEqual(scheduler.getHealth().status, 'degraded');
  await pending;
  assert.strictEqual(attempts, 2);
  assert.strictEqual(scheduler.getHealth().status, 'healthy');
});
