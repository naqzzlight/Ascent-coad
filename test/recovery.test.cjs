const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { approvalNeedsRecovery, validateAtomicBatch } = require('../dist/lib/reliability.js');

process.env.FRONTEND_ORIGIN = 'https://frontend.example.com';
process.env.PUBLIC_API_URL = 'https://api.example.com';
process.env.SUPABASE_URL = 'https://project.supabase.co';
process.env.SUPABASE_ANON_KEY = 'anon-test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-test';
process.env.BLOMP_S3_ENDPOINT = 'https://storage.example.com';
process.env.BLOMP_S3_REGION = 'us-east-1';
process.env.BLOMP_S3_BUCKET = 'test';
process.env.BLOMP_S3_ACCESS_KEY_ID = 'access';
process.env.BLOMP_S3_SECRET_ACCESS_KEY = 'secret';
const { approvalRequestKey } = require('../dist/services/approvals.js');

test('approved operations left by a crash are recoverable, including finalization', () => {
  for (const state of ['none', 'running', 'finalizing', 'recoverable']) assert.ok(approvalNeedsRecovery('approved', state));
  assert.ok(!approvalNeedsRecovery('rejected', 'running'));
  assert.ok(!approvalNeedsRecovery('approved', 'done'));
  const m5 = fs.readFileSync(path.join(__dirname, '../supabase/migrations/005_execution_reconciliation.sql'), 'utf8');
  assert.match(m5, /reconciliation_required/);
  assert.match(m5, /approvals_execution_key_idx/);
  const m6 = fs.readFileSync(path.join(__dirname, '../supabase/migrations/006_build_reconciliation.sql'), 'utf8');
  assert.match(m6, /reconciliation_required/);
});

test('duplicate approval payloads produce the same idempotency key despite object order', () => {
  const base = { ownerId: 'u', projectId: 'p', connectorId: 'c', operation: 'write_file', affectedPaths: ['a'], payload: { path: 'a', content: 'x', nested: { b: 2, a: 1 } } };
  const reordered = { ...base, payload: { nested: { a: 1, b: 2 }, content: 'x', path: 'a' } };
  assert.strictEqual(approvalRequestKey(base), approvalRequestKey(reordered));
});

test('atomic batches reject duplicate paths before any storage write', () => {
  assert.strictEqual(validateAtomicBatch(['a', 'b']), true);
  assert.throws(() => validateAtomicBatch(['a', 'a']));
});

test('migration 003 marks success only after its statements and 004 adds recovery state', () => {
  const m3 = fs.readFileSync(path.join(__dirname, '../supabase/migrations/003_reliability_security.sql'), 'utf8');
  assert.ok(m3.lastIndexOf("insert into public.schema_migrations") > m3.indexOf('create table if not exists public.audit_logs'));
  const m4 = fs.readFileSync(path.join(__dirname, '../supabase/migrations/004_durable_execution.sql'), 'utf8');
  assert.match(m4, /execution_status in .*finalizing/);
  assert.match(m4, /approvals_pending_request_key_idx/);
});
