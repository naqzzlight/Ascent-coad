const test = require('node:test');
const assert = require('node:assert');
const { sign, verifySignature, safeRelPath, validPackage } = require('../dist/sign.js');

test('accepts a fresh valid signature', () => {
  const ts = String(Date.now());
  assert.ok(verifySignature('s'.repeat(20), ts, sign('s'.repeat(20), ts, '{"a":1}'), '{"a":1}'));
});
test('rejects tampered body, wrong secret, stale timestamp, missing parts', () => {
  const sec = 's'.repeat(20), ts = String(Date.now()), sig = sign(sec, ts, 'x');
  assert.ok(!verifySignature(sec, ts, sig, 'y'));
  assert.ok(!verifySignature('o'.repeat(20), ts, sig, 'x'));
  const old = String(Date.now() - 120_000);
  assert.ok(!verifySignature(sec, old, sign(sec, old, 'x'), 'x'));
  assert.ok(!verifySignature(sec, undefined, sig, 'x'));
  assert.ok(!verifySignature(sec, ts, 'short', 'x'));
});
test('safeRelPath blocks traversal and absolute paths', () => {
  assert.strictEqual(safeRelPath('src/App.tsx'), 'src/App.tsx');
  for (const bad of ['../x', 'a/../../x', '/etc/passwd', 'a//b', '', 'a/./b', 'a\0b']) assert.strictEqual(safeRelPath(bad), null, bad);
});
test('validPackage blocks option injection and shell metacharacters', () => {
  for (const ok of ['react', '@scope/pkg', 'lodash@4.17.21', '@a/b@^1.2.3']) assert.ok(validPackage(ok), ok);
  for (const bad of ['--registry=http://evil', '-g', 'a;rm -rf /', 'a b', '$(x)', '../x', '']) assert.ok(!validPackage(bad), bad);
});
