import { supabaseAdmin } from '../lib/clients';
import { config } from '../config';
import { runnerConfigured } from './runner';

export async function checkDependencies() {
  const started = Date.now();
  const migration = await supabaseAdmin.from('schema_migrations').select('version, applied_at').eq('version', '003_reliability_security').maybeSingle();
  const result: Record<string, unknown> = {
    api: { status: 'healthy' },
    database: migration.error ? { status: 'degraded', error: 'migration_verification_failed' } : { status: migration.data ? 'healthy' : 'degraded', migration: migration.data?.version ?? null },
    checkedAt: new Date().toISOString(),
  };
  if (!runnerConfigured()) result.runner = { status: 'not_configured' };
  else {
    const at = Date.now();
    try {
      const res = await fetch(`${config.PREVIEW_RUNNER_URL}/health`, { signal: AbortSignal.timeout(3000) });
      result.runner = { status: res.ok ? 'healthy' : 'degraded', latencyMs: Date.now() - at };
    } catch (e: any) {
      result.runner = { status: 'down', latencyMs: Date.now() - at, error: String(e?.message ?? 'unreachable').slice(0, 200) };
    }
  }
  const runner = result.runner as any;
  await supabaseAdmin.from('runner_health').upsert({
    id: true, status: runner.status === 'healthy' ? 'healthy' : runner.status === 'down' ? 'down' : 'degraded',
    latency_ms: runner.latencyMs ?? null, detail: runner, checked_at: new Date().toISOString(),
  });
  result.latencyMs = Date.now() - started;
  return result;
}

export async function getConnectorHealth(ownerId: string, connectorId: string) {
  const { data: c } = await supabaseAdmin.from('connectors').select('id, revoked_at, last_used_at, platform').eq('id', connectorId).eq('owner_id', ownerId).maybeSingle();
  if (!c) return null;
  const status = c.revoked_at ? 'revoked' : c.last_used_at && Date.now() - new Date(c.last_used_at).getTime() < 86_400_000 ? 'healthy' : 'stale';
  await supabaseAdmin.from('connector_health').upsert({ connector_id: connectorId, owner_id: ownerId, status, detail: { platform: c.platform, lastUsedAt: c.last_used_at }, checked_at: new Date().toISOString() });
  return { connectorId, status, lastUsedAt: c.last_used_at, checkedAt: new Date().toISOString() };
}
