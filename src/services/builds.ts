import { randomUUID } from 'crypto';
import { supabaseAdmin } from '../lib/clients';
import { HttpError } from '../lib/errors';
import { logActivity, type Actor } from './activity';
import { collectContents, latestVersion } from './files';
import { runnerRequest } from './runner';
import { DEFAULT_QUOTA, MAX_BUILD_ATTEMPTS, redactError, retryAllowed } from '../lib/reliability';

const TERMINAL = new Set(['ready', 'failed', 'reconciliation_required']);

export async function startBuild(ownerId: string, projectId: string, actor: Actor, executionKey?: string) {
  const logicalKey = executionKey ?? `build:${randomUUID()}`;
  if (executionKey) {
    const { data: existing } = await supabaseAdmin.from('builds').select('*').eq('execution_key', logicalKey).maybeSingle();
    if (existing) return existing;
  }
  const { data: quota } = await supabaseAdmin.from('user_quotas').select('max_concurrent_builds').eq('owner_id', ownerId).maybeSingle();
  const { count } = await supabaseAdmin.from('builds').select('id', { count: 'exact', head: true })
    .eq('owner_id', ownerId).in('status', ['queued', 'installing', 'building']);
  if ((count ?? 0) >= Number(quota?.max_concurrent_builds ?? DEFAULT_QUOTA.maxConcurrentBuilds)) {
    throw new HttpError(429, 'Build concurrency limit reached', 'build_concurrency_limit');
  }
  const files = await collectContents(projectId);
  const v = await latestVersion(projectId);
  const job = await runnerRequest<{ jobId: string }>('POST', '/jobs', { type: 'build', projectId, executionKey: logicalKey, files });
  const { data, error } = await supabaseAdmin.from('builds').insert({
    project_id: projectId, owner_id: ownerId, runner_job_id: job.jobId, execution_key: logicalKey, version_number: v?.number ?? null,
    attempt: 1, max_attempts: MAX_BUILD_ATTEMPTS,
  }).select('*').single();
  if (error?.code === '23505') {
    const { data: existing } = await supabaseAdmin.from('builds').select('*').eq('execution_key', logicalKey).maybeSingle();
    if (existing) return existing;
  }
  if (error) throw new HttpError(500, 'Could not record build');
  await logActivity(ownerId, projectId, actor, 'preview.build_started', { buildId: data.id });
  return data;
}

/** Polls the runner for progress and persists it. Safe to call repeatedly. */
export async function refreshBuild(row: any) {
  if (TERMINAL.has(row.status)) return row;
  const logicalKey = row.execution_key ?? `build:${row.id}`;
  let j: { status: string; logs?: string[]; previewUrl?: string; error?: string };
  try {
    j = await runnerRequest('GET', `/jobs/${encodeURIComponent(row.runner_job_id)}?projectId=${row.project_id}`);
  } catch (e: any) {
    if (retryAllowed(row.attempt ?? 1, row.max_attempts ?? MAX_BUILD_ATTEMPTS)) {
      const files = await collectContents(row.project_id);
      const retryAttempt = (row.attempt ?? 1) + 1;
      const retryKey = `${logicalKey}:attempt:${retryAttempt}`;
      const retry = await runnerRequest<{ jobId: string }>('POST', '/jobs', { type: 'build', projectId: row.project_id, executionKey: retryKey, files });
      const { data } = await supabaseAdmin.from('builds').update({ runner_job_id: retry.jobId, status: 'queued', attempt: retryAttempt, last_error: redactError(e?.message) }).eq('id', row.id).select('*').single();
      return data ?? row;
    }
    const { data } = await supabaseAdmin.from('builds').update({ status: 'failed', error: redactError(e?.message), last_error: redactError(e?.message), finished_at: new Date().toISOString() }).eq('id', row.id).select('*').single();
    return data ?? row;
  }
  const status = ['queued', 'installing', 'building', 'ready', 'failed', 'reconciliation_required'].includes(j.status) ? j.status : 'reconciliation_required';
  if (status === 'failed' && retryAllowed(row.attempt ?? 1, row.max_attempts ?? MAX_BUILD_ATTEMPTS)) {
    const files = await collectContents(row.project_id);
    const retryAttempt = (row.attempt ?? 1) + 1;
    const retryKey = `${logicalKey}:attempt:${retryAttempt}`;
    const retry = await runnerRequest<{ jobId: string }>('POST', '/jobs', { type: 'build', projectId: row.project_id, executionKey: retryKey, files });
    const { data } = await supabaseAdmin.from('builds').update({ runner_job_id: retry.jobId, status: 'queued', attempt: retryAttempt, last_error: redactError(j.error) }).eq('id', row.id).select('*').single();
    return data ?? row;
  }
  const done = TERMINAL.has(status);
  const { data } = await supabaseAdmin.from('builds').update({
    status, preview_url: j.previewUrl ?? null, error: j.error ?? null, last_error: j.error ?? null, logs: (j.logs ?? []).slice(-200),
    finished_at: done ? new Date().toISOString() : null,
  }).eq('id', row.id).select('*').single();
  if (done) {
    await logActivity(row.owner_id, row.project_id, { type: 'system', label: 'Preview' },
      status === 'ready' ? 'preview.build_ready' : 'preview.build_failed', { buildId: row.id, error: j.error });
  }
  return data ?? row;
}

export async function latestBuild(projectId: string) {
  const { data } = await supabaseAdmin.from('builds').select('*')
    .eq('project_id', projectId).order('created_at', { ascending: false }).limit(1).maybeSingle();
  return data ? refreshBuild(data) : null;
}

export async function listBuilds(projectId: string) {
  const { data, error } = await supabaseAdmin.from('builds')
    .select('id, status, version_number, preview_url, error, created_at, finished_at')
    .eq('project_id', projectId).order('created_at', { ascending: false }).limit(20);
  if (error) throw new HttpError(500, 'Could not list builds');
  return data;
}
