const test = require('node:test');
const assert = require('node:assert');
const { assertQuota, retryAllowed, redactError, DEFAULT_QUOTA } = require('../dist/lib/reliability.js');

test('storage quotas reject only usage beyond the configured limit', () => {
  assert.doesNotThrow(() => assertQuota(90, 10, 100));
  assert.throws(() => assertQuota(90, 11, 100), (e) => e.code === 'storage_quota_exceeded');
  assert.strictEqual(DEFAULT_QUOTA.maxConcurrentBuilds, 2);
});

test('build retry policy is bounded', () => {
  assert.ok(retryAllowed(1, 3));
  assert.ok(retryAllowed(2, 3));
  assert.ok(!retryAllowed(3, 3));
  assert.ok(!retryAllowed(0, 0));
});

test('runner and preview errors are safely bounded to one line', () => {
  assert.strictEqual(redactError('a\n\tb', 20), 'a b');
  assert.strictEqual(redactError('123456789', 4), '1234');
});
