// Route-level tests against a fake Supabase Auth server. No real email is sent; this checks wiring, types and validation order.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const calls = [];
let verifyUserId = '11111111-1111-1111-1111-111111111111';
const session = (id = '11111111-1111-1111-1111-111111111111', email = 'a@b.co') => ({ access_token: 'AT', refresh_token: 'RT', expires_in: 3600, expires_at: 9999999999, token_type: 'bearer', user: { id, email, aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2020-01-01T00:00:00Z' } });
const fake = http.createServer((req, res) => {
  let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
    const url = new URL(req.url, 'http://x'); const json = body ? JSON.parse(body) : {};
    calls.push({ m: req.method, p: url.pathname, b: json, auth: req.headers.authorization });
    const send = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (url.pathname === '/auth/v1/verify') return send(200, session(verifyUserId));
    if (url.pathname === '/auth/v1/signup') return send(200, { id: '11111111-1111-1111-1111-111111111111', email: json.email, aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2020-01-01T00:00:00Z' });
    if (url.pathname === '/auth/v1/recover' || url.pathname === '/auth/v1/resend') return send(200, {});
    if (url.pathname === '/auth/v1/user' && req.method === 'GET') return send(200, session().user);
    if (url.pathname === '/auth/v1/user' && req.method === 'PUT') return send(200, session().user);
    if (url.pathname.startsWith('/auth/v1/admin/users/')) return send(200, session().user);
    if (url.pathname === '/auth/v1/logout') { res.writeHead(204); return res.end(); }
    send(404, { msg: 'nf' });
  });
});

let base, srv;
test.before(async () => {
  await new Promise((r) => fake.listen(0, r));
  Object.assign(process.env, {
    NODE_ENV: 'test', FRONTEND_ORIGIN: 'https://frontend.example.com', PUBLIC_API_URL: 'https://api.example.com',
    SUPABASE_URL: `http://127.0.0.1:${fake.address().port}`, SUPABASE_ANON_KEY: 'anon-test-key', SUPABASE_SERVICE_ROLE_KEY: 'service-test-key',
    BLOMP_S3_ENDPOINT: 'https://storage.example.com', BLOMP_S3_REGION: 'us-east-1', BLOMP_S3_BUCKET: 'b', BLOMP_S3_ACCESS_KEY_ID: 'a', BLOMP_S3_SECRET_ACCESS_KEY: 's',
  });
  const { app } = require('../dist/index.js');
  srv = http.createServer(app); await new Promise((r) => srv.listen(0, r)); base = `http://127.0.0.1:${srv.address().port}`;
});
test.after(() => { srv.close(); fake.close(); });

const post = (path, body, token) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
const seen = (p) => calls.filter((c) => c.p === p);
const reset = () => (calls.length = 0);

test('signup: 4-char password rejected by the backend, 5-char accepted and sent to Supabase', async () => {
  reset();
  let r = await post('/auth/signup', { email: 'new1@example.com', password: '1234' });
  assert.strictEqual(r.status, 400);
  assert.match(JSON.stringify(await r.json()), /at least 5 characters/);
  assert.strictEqual(seen('/auth/v1/signup').length, 0);
  r = await post('/auth/signup', { email: 'new1@example.com', password: '12345' });
  assert.strictEqual(r.status, 201);
  assert.strictEqual(seen('/auth/v1/signup').length, 1);
});

test('verify-email: only exactly 6 digits reach Supabase, with verification type "signup"', async () => {
  reset();
  for (const otp of ['12345', '1234567', '12345a', '12 456']) {
    const r = await post('/auth/verify-email', { email: 'v1@example.com', otp });
    assert.strictEqual(r.status, 400, otp);
  }
  assert.strictEqual(seen('/auth/v1/verify').length, 0);
  const r = await post('/auth/verify-email', { email: 'v1@example.com', otp: '123456' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await r.json()).accessToken, 'AT');
  const v = seen('/auth/v1/verify');
  assert.strictEqual(v.length, 1); assert.strictEqual(v[0].b.type, 'signup'); assert.strictEqual(v[0].b.token, '123456');
});

test('forgot-password: generic response; reset uses type "recovery"; weak password does not consume the OTP', async () => {
  reset();
  let r = await post('/auth/forgot-password', { email: 'nobody@example.com' });
  assert.strictEqual(r.status, 200);
  assert.match((await r.json()).message, /If the account exists/);
  r = await post('/auth/reset-password', { email: 'f1@example.com', otp: '123456', newPassword: '1234' });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(seen('/auth/v1/verify').length, 0, 'OTP must not be spent on an invalid password');
  r = await post('/auth/reset-password', { email: 'f1@example.com', otp: '12345', newPassword: '12345' });
  assert.strictEqual(r.status, 400);
  r = await post('/auth/reset-password', { email: 'f1@example.com', otp: '123456', newPassword: '12345' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(seen('/auth/v1/verify')[0].b.type, 'recovery');
  const upd = calls.find((c) => c.p.startsWith('/auth/v1/admin/users/') && c.m === 'PUT');
  assert.strictEqual(upd.b.password, '12345');
});

test('email change: needs a session, starts Supabase flow, verifies with type "email_change", checks account ownership', async () => {
  reset();
  let r = await post('/auth/change-email', { newEmail: 'new@example.com' });
  assert.strictEqual(r.status, 401);
  r = await post('/auth/change-email', { newEmail: 'new@example.com' }, 'AT');
  assert.strictEqual(r.status, 200);
  const put = calls.find((c) => c.m === 'PUT' && c.p === '/auth/v1/user' && c.b.email);
  assert.strictEqual(put.b.email, 'new@example.com'); assert.strictEqual(put.auth, 'Bearer AT');
  r = await post('/auth/verify-email-change', { newEmail: 'new@example.com', otp: '12345' }, 'AT');
  assert.strictEqual(r.status, 400);
  r = await post('/auth/verify-email-change', { newEmail: 'new@example.com', otp: '123456' }, 'AT');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(seen('/auth/v1/verify').pop().b.type, 'email_change');
  verifyUserId = '22222222-2222-2222-2222-222222222222';
  r = await post('/auth/verify-email-change', { newEmail: 'new@example.com', otp: '123456' }, 'AT');
  assert.strictEqual(r.status, 403);
});

test('OTP verification is rate limited per IP+email', async () => {
  let last = 0;
  for (let i = 0; i < 12; i++) last = (await post('/auth/verify-email', { email: 'rl@example.com', otp: '123456' })).status;
  assert.strictEqual(last, 429);
});
