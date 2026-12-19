const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHmac } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const secret = 'integration-runner-secret-123';
const port = 19000 + Math.floor(Math.random() * 500);
let child;
let root;

function signedRequest(body) {
  const payload = JSON.stringify(body);
  const timestamp = Date.now().toString();
  const signature = createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex');
  return fetch(`http://127.0.0.1:${port}/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-ascent-timestamp': timestamp, 'x-ascent-signature': signature },
    body: payload,
  });
}

async function waitForRunner() {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('runner did not start');
}

test.before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'ascent-http-'));
  child = spawn(process.execPath, ['dist/index.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, RUNNER_SECRET: secret, FRONTEND_ORIGIN: 'http://frontend.test', PREVIEW_HOST_SUFFIX: 'localhost', PORT: String(port), WORK_DIR: path.join(root, 'work'), STATE_FILE: path.join(root, 'jobs.json'), PERSISTENCE_ROOT: root },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitForRunner();
});

test.after(async () => {
  child?.kill('SIGTERM');
  await new Promise((resolve) => child?.once('exit', resolve) ?? resolve());
  await fs.rm(root, { recursive: true, force: true });
});

test('concurrent duplicate HTTP submissions share one durable runner job', async () => {
  const body = { type: 'build', projectId: 'project-1', executionKey: 'approval:test-attempt-1', files: { 'index.html': '<!doctype html><title>ok</title>' } };
  const responses = await Promise.all(Array.from({ length: 8 }, () => signedRequest(body)));
  const json = await Promise.all(responses.map((r) => r.json()));
  assert.equal(new Set(json.map((x) => x.jobId)).size, 1);
  assert.ok(json.filter((x) => x.existing === true).length >= 1);
  assert.ok(responses.every((r) => r.status === 200 || r.status === 202));
});

test('concurrent preparation failure settles reservation without hanging or unhandled rejection', async () => {
  const body = { type: 'build', projectId: 'project-failure', executionKey: 'approval:invalid-path', files: { '../escape.html': '<p>blocked</p>' } };
  const responses = await Promise.all(Array.from({ length: 4 }, () => signedRequest(body)));
  const json = await Promise.all(responses.map((r) => r.json()));
  assert.equal(responses[0].status, 400);
  assert.ok(responses.slice(1).every((r) => r.status === 503));
  assert.ok(json.every((x) => typeof x.error === 'string'));
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
});
