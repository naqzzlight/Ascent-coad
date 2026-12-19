const test = require('node:test');
const assert = require('node:assert');
const { createHash } = require('node:crypto');
const { safePath, checkContent, MAX_FILE_BYTES } = require('../dist/lib/paths.js');
const { generateConnectorToken, hashToken } = require('../dist/lib/tokens.js');
const { verifyPkceS256 } = require('../dist/lib/pkce.js');

test('safePath accepts normal paths and rejects traversal / absolute / empty segments', () => {
  assert.strictEqual(safePath('src/App.tsx'), 'src/App.tsx');
  assert.strictEqual(safePath('a\\b.txt'), 'a/b.txt');
  for (const bad of ['../x', 'a/../b', '/abs', 'a//b', './a', '', 'a\0b', 'x'.repeat(301)]) {
    assert.throws(() => safePath(bad), undefined, JSON.stringify(bad));
  }
  assert.throws(() => safePath(42));
});

test('checkContent rejects binary and oversized content', () => {
  assert.strictEqual(checkContent('hello'), 'hello');
  assert.throws(() => checkContent('a\0b'));
  assert.throws(() => checkContent('x'.repeat(MAX_FILE_BYTES + 1)));
});

test('connector tokens are random, prefixed, and stored only as a matching hash', () => {
  const a = generateConnectorToken(), b = generateConnectorToken();
  assert.ok(a.token.startsWith('asc_') && a.token.length > 40);
  assert.notStrictEqual(a.token, b.token);
  assert.strictEqual(a.hash, hashToken(a.token));
  assert.ok(!a.hash.includes(a.token));
});

test('PKCE S256 verifies the right verifier only', () => {
  const verifier = 'a'.repeat(43) + 'B1-._~';
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  assert.ok(verifyPkceS256(verifier, challenge));
  assert.ok(!verifyPkceS256(verifier + 'x', challenge));
  assert.ok(!verifyPkceS256('short', challenge));
  assert.ok(!verifyPkceS256(verifier, 'wrong'));
});
