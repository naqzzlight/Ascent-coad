const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

process.env.NODE_ENV = 'test';
process.env.FRONTEND_ORIGIN = 'https://frontend.example.com';
process.env.PUBLIC_API_URL = 'https://api.example.com';
process.env.SUPABASE_URL = 'https://project.supabase.co';
process.env.SUPABASE_ANON_KEY = 'anon-test-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-test-key';
process.env.BLOMP_S3_ENDPOINT = 'https://storage.example.com';
process.env.BLOMP_S3_REGION = 'us-east-1';
process.env.BLOMP_S3_BUCKET = 'test-bucket';
process.env.BLOMP_S3_ACCESS_KEY_ID = 'test-access';
process.env.BLOMP_S3_SECRET_ACCESS_KEY = 'test-secret';

const { app } = require('../dist/index.js');

test('health endpoint is public and hardened', async () => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  const response = await fetch(`http://127.0.0.1:${port}/health`);
  assert.strictEqual(response.status, 200);
  assert.strictEqual((await response.json()).ok, true);
  assert.strictEqual(response.headers.get('x-powered-by'), null);
  assert.ok(response.headers.get('content-security-policy'));
  await new Promise((resolve) => server.close(resolve));
});

test('unknown routes do not leak implementation details', async () => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  const response = await fetch(`http://127.0.0.1:${port}/does-not-exist`);
  assert.strictEqual(response.status, 404);
  assert.deepStrictEqual(await response.json(), { error: 'Not found' });
  await new Promise((resolve) => server.close(resolve));
});
