import { supabaseAdmin } from '../lib/clients';
import { HttpError } from '../lib/errors';
import { logActivity, type Actor } from './activity';
import { collectContents, latestVersion } from './files';
import { runnerRequest } from './runner';

const TERMINAL = new Set(['ready', 'failed']);

export async function startBuild(ownerId: string, projectId: string, actor: Actor) {
  const files = await collectContents(projectId);
  const v = await latestVersion(projectId);
  const job = await runnerRequest<{ jobId: string }>('POST', '/jobs', { type: 'build', projectId, files });
  const { data, error } = await supabaseAdmin.from('builds').insert({
    project_id: projectId, owner_id: ownerId, runner_job_id: job.jobId, version_number: v?.number ?? null,
  }).select('*').single();
  if (error) throw new HttpError(500, 'Could not record build');
  await logActivity(ownerId, projectId, actor, 'preview.build_started', { buildId: data.id });
  return data;
}

/** Polls the runner for progress and persists it. Safe to call repeatedly. */
export async function refreshBuild(row: any) {
  if (TERMINAL.has(row.status)) return row;
  const j = await runnerRequest<{ status: string; logs?: string[]; previewUrl?: string; error?: string }>(
    'GET', `/jobs/${encodeURIComponent(row.runner_job_id)}?projectId=${row.project_id}`);
  const status = ['queued', 'installing', 'building', 'ready', 'failed'].includes(j.status) ? j.status : 'building';
  const done = TERMINAL.has(status);
  const { data } = await supabaseAdmin.from('builds').update({
    status, preview_url: j.previewUrl ?? null, error: j.error ?? null, logs: (j.logs ?? []).slice(-200),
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
