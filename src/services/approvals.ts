import { createHash } from 'crypto';
import { supabaseAdmin } from '../lib/clients';
import { HttpError } from '../lib/errors';
import { logActivity } from './activity';
import { startBuild } from './builds';
import { collectContents, commit, deleteFile, readFile, writeFile, writeFilesAtomic } from './files';
import { runnerConfigured, runnerRequest } from './runner';

export type Operation = 'delete_file' | 'write_file' | 'run_command' | 'install_dependency' | 'build_preview';
type ExecStatus = 'done' | 'failed' | 'not_configured' | 'running' | 'recoverable' | 'reconciliation_required';
const stable = (v: any): any => Array.isArray(v) ? v.map(stable) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])])) : v;
export const approvalRequestKey = (a: { ownerId: string; projectId: string; connectorId: string; operation: Operation; payload: Record<string, unknown>; affectedPaths: string[] }) =>
  createHash('sha256').update(JSON.stringify(stable({ ownerId: a.ownerId, projectId: a.projectId, connectorId: a.connectorId, operation: a.operation, payload: a.payload, affectedPaths: a.affectedPaths }))).digest('hex');

export async function createApproval(a: {
  ownerId: string; projectId: string; connectorId: string; platform: string; operation: Operation;
  payload: Record<string, unknown>; affectedPaths: string[]; risk: 'low' | 'medium' | 'high';
  riskReason: string; summary: string;
}) {
  const key = approvalRequestKey(a);
  const { data: duplicate } = await supabaseAdmin.from('approvals').select('*').eq('owner_id', a.ownerId).eq('project_id', a.projectId)
    .eq('connector_id', a.connectorId).eq('operation', a.operation).eq('request_key', key).eq('status', 'pending').maybeSingle();
  if (duplicate) return duplicate;
  const { data, error } = await supabaseAdmin.from('approvals').insert({
    owner_id: a.ownerId, project_id: a.projectId, connector_id: a.connectorId, platform: a.platform,
    operation: a.operation, payload: a.payload, affected_paths: a.affectedPaths, risk: a.risk,
    risk_reason: a.riskReason, summary: a.summary, request_key: key,
  }).select('*').single();
  if (error?.code === '23505') {
    const { data: raced } = await supabaseAdmin.from('approvals').select('*').eq('owner_id', a.ownerId).eq('request_key', key).eq('status', 'pending').maybeSingle();
    if (raced) return raced;
  }
  if (error) throw new HttpError(500, 'Could not create approval request');
  await logActivity(a.ownerId, a.projectId, { type: 'ai', label: a.platform, connectorId: a.connectorId },
    'approval.requested', { approvalId: data.id, operation: a.operation, paths: a.affectedPaths });
  return data;
}

async function execute(approval: any): Promise<{ status: ExecStatus; result: any }> {
  const actor = { type: 'ai' as const, label: approval.platform, connectorId: approval.connector_id ?? undefined };
  try {
    switch (approval.operation) {
      case 'delete_file': {
        let alreadyAbsent = false;
        try { await readFile(approval.project_id, approval.payload.path); }
        catch (e: any) {
          if (e?.status === 404 && e?.code === 'not_found') alreadyAbsent = true;
          else throw e;
        }
        // On the first attempt, absence is ambiguous and must not be treated as success.
        if (alreadyAbsent && Number(approval.execution_attempts ?? 1) <= 1) throw new Error('File not found');
        if (!alreadyAbsent) await deleteFile(approval.project_id, approval.payload.path);
        // commit() is manifest-idempotent: it creates no duplicate version if recovery already committed.
        const v = await commit(approval.project_id, `Delete ${approval.payload.path}`, actor);
        return { status: 'done', result: { version: v.number, alreadyApplied: alreadyAbsent } };
      }
      case 'write_file': {
        let current: string | undefined;
        try { current = await readFile(approval.project_id, approval.payload.path); }
        catch (e: any) {
          if (!(e?.status === 404 && e?.code === 'not_found')) throw e;
        }
        if (current !== approval.payload.content) await writeFile(approval.project_id, approval.payload.path, approval.payload.content);
        // A same-content replay is safe; commit() returns the existing version for an unchanged manifest.
        const v = await commit(approval.project_id, approval.payload.message || `Update ${approval.payload.path}`, actor);
        return { status: 'done', result: { version: v.number, alreadyApplied: current === approval.payload.content } };
      }
      case 'build_preview': {
        if (!runnerConfigured()) return { status: 'not_configured', result: { note: 'Execution runner not configured; nothing was built.' } };
        const b = await startBuild(approval.owner_id, approval.project_id, actor, approval.execution_key);
        return { status: 'done', result: { buildId: b.id } };
      }
      case 'run_command':
      case 'install_dependency': {
        if (!runnerConfigured()) return { status: 'not_configured', result: { note: 'Execution runner not configured; nothing was run.' } };
        const files = await collectContents(approval.project_id);
        const isInstall = approval.operation === 'install_dependency';
        const job = await runnerRequest<{ jobId: string }>('POST', '/jobs', {
          type: isInstall ? 'install' : 'command', projectId: approval.project_id, executionKey: approval.execution_key,
          ...(isInstall ? { package: approval.payload.package } : { command: approval.payload.command }), files,
        });
        return { status: 'running', result: { jobId: job.jobId } };
      }
      default: return { status: 'failed', result: { error: 'Unknown operation' } };
    }
  } catch (e: any) {
    const message = String(e?.message ?? 'Execution failed').slice(0, 1000);
    // A command may have reached the runner before the response was lost; never replay it blindly.
    if (['run_command', 'install_dependency', 'build_preview'].includes(approval.operation)) {
      return { status: 'reconciliation_required', result: { error: message, retryable: false, reconciliationRequired: true, executionKey: approval.execution_key } };
    }
    return { status: 'recoverable', result: { error: message, retryable: true } };
  }
}

async function setExecution(approvalId: string, patch: Record<string, unknown>, from: string[] = ['running']) {
  const { data } = await supabaseAdmin.from('approvals').update(patch).eq('id', approvalId).in('execution_status', from).select('*').maybeSingle();
  return data;
}

/** Poll runner and persist changed files before reporting an installation as successful. */
export async function refreshExecution(ownerId: string, approvalId: string) {
  const { data: ap } = await supabaseAdmin.from('approvals').select('*').eq('id', approvalId).eq('owner_id', ownerId).maybeSingle();
  if (!ap) throw new HttpError(404, 'Approval not found');
  if (!['none', 'running', 'recoverable', 'finalizing'].includes(ap.execution_status)) return ap;
  const jobId = (ap.execution_result as any)?.jobId;
  if (!jobId) {
    const { data } = await setExecution(ap.id, { execution_status: ['run_command', 'install_dependency'].includes(ap.operation) ? 'reconciliation_required' : 'recoverable', execution_last_error: 'Missing runner job id', execution_result: { retryable: false, reconciliationRequired: ['run_command', 'install_dependency'].includes(ap.operation), executionKey: ap.execution_key } }, ['none', 'running', 'recoverable', 'finalizing']);
    return data ?? ap;
  }
  const j = await runnerRequest<{ status: string; logs?: string[]; error?: string; changedFiles?: Record<string, string> }>('GET', `/jobs/${encodeURIComponent(jobId)}?projectId=${ap.project_id}`);
  if (j.status === 'reconciliation_required') {
    const { data } = await supabaseAdmin.from('approvals').update({ execution_status: 'reconciliation_required', execution_finished_at: new Date().toISOString(), execution_last_error: j.error ?? 'Runner requires reconciliation', execution_result: { jobId, logs: (j.logs ?? []).slice(-100), runnerStatus: j.status, reconciliationRequired: true } })
      .eq('id', ap.id).in('execution_status', ['running', 'recoverable', 'finalizing']).select('*').maybeSingle();
    return data ?? ap;
  }
  if (!['done', 'failed'].includes(j.status)) {
    const { data } = await supabaseAdmin.from('approvals').update({ execution_result: { jobId, logs: (j.logs ?? []).slice(-100), runnerStatus: j.status } }).eq('id', ap.id).in('execution_status', ['running', 'recoverable']).select('*').maybeSingle();
    return data ?? ap;
  }
  const { data: claim } = await supabaseAdmin.from('approvals').update({ execution_status: 'finalizing', execution_result: { jobId, logs: (j.logs ?? []).slice(-100), error: j.error } })
    .eq('id', ap.id).in('execution_status', ['running', 'recoverable']).select('*').maybeSingle();
  if (!claim) return ap;
  if (j.status === 'failed') {
    const { data } = await supabaseAdmin.from('approvals').update({ execution_status: 'failed', execution_finished_at: new Date().toISOString(), execution_last_error: j.error ?? 'Runner job failed' }).eq('id', ap.id).eq('execution_status', 'finalizing').select('*').maybeSingle();
    return data ?? claim;
  }
  try {
    if (j.changedFiles && Object.keys(j.changedFiles).length) {
      await writeFilesAtomic(ap.project_id, j.changedFiles);
      const actor = { type: 'ai' as const, label: ap.platform, connectorId: ap.connector_id ?? undefined };
      await commit(ap.project_id, `Install ${ap.payload.package}`, actor);
    }
    const { data } = await supabaseAdmin.from('approvals').update({ execution_status: 'done', execution_finished_at: new Date().toISOString(), execution_last_error: null }).eq('id', ap.id).eq('execution_status', 'finalizing').select('*').maybeSingle();
    await logActivity(ownerId, ap.project_id, { type: 'system', label: 'Runner' }, 'execution.done', { approvalId: ap.id, operation: ap.operation });
    return data ?? claim;
  } catch (e: any) {
    const { data } = await supabaseAdmin.from('approvals').update({ execution_status: 'recoverable', execution_last_error: String(e?.message ?? 'Could not persist runner results').slice(0, 1000), execution_result: { jobId, retryable: true } }).eq('id', ap.id).eq('execution_status', 'finalizing').select('*').maybeSingle();
    return data ?? claim;
  }
}

export async function recoverApprovedApprovals() {
  // A process crash can leave finalization half-done. Re-open stale finalizers safely.
  await supabaseAdmin.from('approvals').update({ execution_status: 'recoverable', execution_last_error: 'Recovered after process restart' })
    .eq('status', 'approved').eq('execution_status', 'finalizing').lt('execution_started_at', new Date(Date.now() - 60_000).toISOString());
  const { data } = await supabaseAdmin.from('approvals').select('*').eq('status', 'approved').in('execution_status', ['none', 'running', 'recoverable', 'finalizing']).limit(50);
  for (const raw of data ?? []) {
    // Backfill an identity before any retry so legacy rows cannot create duplicate runner jobs.
    let ap = raw;
    if (!ap.execution_key) {
      const { data: keyed } = await supabaseAdmin.from('approvals').update({ execution_key: `approval:${ap.id}`, execution_attempts: Number(ap.execution_attempts ?? 0) })
        .eq('id', ap.id).is('execution_key', null).select('*').maybeSingle();
      ap = keyed ?? { ...ap, execution_key: `approval:${ap.id}`, execution_attempts: Number(ap.execution_attempts ?? 0) };
    }
    if (ap.execution_key) {
      const { data: attempted } = await supabaseAdmin.from('approvals').update({ execution_attempts: Number(ap.execution_attempts ?? 0) + 1 })
        .eq('id', ap.id).in('execution_status', ['none', 'running', 'recoverable', 'finalizing']).select('*').maybeSingle();
      ap = attempted ?? { ...ap, execution_attempts: Number(ap.execution_attempts ?? 0) + 1 };
    }
    if (['run_command', 'install_dependency'].includes(ap.operation) && ap.execution_result?.jobId) await refreshExecution(ap.owner_id, ap.id).catch(() => undefined);
    else {
      const r = await execute(ap);
      await supabaseAdmin.from('approvals').update({ execution_status: r.status, execution_result: r.result, execution_finished_at: r.status !== 'running' ? new Date().toISOString() : null }).eq('id', ap.id).in('execution_status', ['none', 'running', 'recoverable', 'finalizing']);
    }
  }
}

export async function decide(ownerId: string, approvalId: string, decision: 'approve' | 'reject') {
  if (decision === 'reject') {
    const { data, error } = await supabaseAdmin.from('approvals').update({ status: 'rejected', decided_at: new Date().toISOString(), execution_finished_at: new Date().toISOString() })
      .eq('id', approvalId).eq('owner_id', ownerId).eq('status', 'pending').select('*').maybeSingle();
    if (error) throw new HttpError(500, 'Could not update approval');
    if (!data) throw new HttpError(409, 'Approval not found or already decided');
    await logActivity(ownerId, data.project_id, { type: 'user', label: 'You' }, 'approval.rejected', { approvalId, operation: data.operation });
    return data;
  }
  // The approval is only considered complete after execution reaches a terminal state.
  const { data, error } = await supabaseAdmin.from('approvals').update({ status: 'approved', decided_at: new Date().toISOString(), execution_status: 'running', execution_started_at: new Date().toISOString(), execution_attempts: 1, execution_key: `approval:${approvalId}`, execution_result: { phase: 'executing', executionKey: `approval:${approvalId}` } })
    .eq('id', approvalId).eq('owner_id', ownerId).eq('status', 'pending').select('*').maybeSingle();
  if (error) throw new HttpError(500, 'Could not update approval');
  if (!data) throw new HttpError(409, 'Approval not found or already decided');
  const r = await execute(data);
  const { data: final } = await supabaseAdmin.from('approvals').update({ execution_status: r.status, execution_result: r.result, execution_finished_at: r.status === 'running' ? null : new Date().toISOString(), execution_last_error: ['recoverable', 'reconciliation_required'].includes(r.status) ? r.result?.error : null })
    .eq('id', approvalId).eq('execution_status', 'running').select('*').maybeSingle();
  const out = final ?? data;
  await logActivity(ownerId, data.project_id, { type: 'user', label: 'You' }, 'approval.approved', { approvalId, operation: data.operation, execution: out.execution_status });
  return out;
}
