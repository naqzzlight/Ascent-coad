import { supabaseAdmin } from '../lib/clients';
import { HttpError } from '../lib/errors';
import { logActivity } from './activity';
import { startBuild } from './builds';
import { collectContents, commit, deleteFile, writeFile } from './files';
import { runnerConfigured, runnerRequest } from './runner';

export type Operation = 'delete_file' | 'write_file' | 'run_command' | 'install_dependency' | 'build_preview';

export async function createApproval(a: {
  ownerId: string; projectId: string; connectorId: string; platform: string; operation: Operation;
  payload: Record<string, unknown>; affectedPaths: string[]; risk: 'low' | 'medium' | 'high';
  riskReason: string; summary: string;
}) {
  const { data, error } = await supabaseAdmin.from('approvals').insert({
    owner_id: a.ownerId, project_id: a.projectId, connector_id: a.connectorId, platform: a.platform,
    operation: a.operation, payload: a.payload, affected_paths: a.affectedPaths, risk: a.risk,
    risk_reason: a.riskReason, summary: a.summary,
  }).select('*').single();
  if (error) throw new HttpError(500, 'Could not create approval request');
  await logActivity(a.ownerId, a.projectId, { type: 'ai', label: a.platform, connectorId: a.connectorId },
    'approval.requested', { approvalId: data.id, operation: a.operation, paths: a.affectedPaths });
  return data;
}

type Exec = { status: 'done' | 'failed' | 'not_configured' | 'running'; result: unknown };

async function execute(approval: any): Promise<Exec> {
  const actor = { type: 'ai' as const, label: approval.platform, connectorId: approval.connector_id ?? undefined };
  try {
    switch (approval.operation) {
      case 'delete_file': {
        await deleteFile(approval.project_id, approval.payload.path);
        const v = await commit(approval.project_id, `Delete ${approval.payload.path}`, actor);
        return { status: 'done', result: { version: v.number } };
      }
      case 'write_file': {
        await writeFile(approval.project_id, approval.payload.path, approval.payload.content);
        const v = await commit(approval.project_id, approval.payload.message || `Update ${approval.payload.path}`, actor);
        return { status: 'done', result: { version: v.number } };
      }
      case 'build_preview': {
        if (!runnerConfigured()) return { status: 'not_configured', result: { note: 'Execution runner not configured; nothing was built.' } };
        const b = await startBuild(approval.owner_id, approval.project_id, actor);
        return { status: 'done', result: { buildId: b.id } };
      }
      case 'run_command':
      case 'install_dependency': {
        if (!runnerConfigured()) return { status: 'not_configured', result: { note: 'Execution runner not configured; nothing was run.' } };
        const files = await collectContents(approval.project_id);
        const isInstall = approval.operation === 'install_dependency';
        const job = await runnerRequest<{ jobId: string }>('POST', '/jobs', {
          type: isInstall ? 'install' : 'command', projectId: approval.project_id,
          ...(isInstall ? { package: approval.payload.package } : { command: approval.payload.command }), files,
        });
        return { status: 'running', result: { jobId: job.jobId } };
      }
      default:
        return { status: 'failed', result: { error: 'Unknown operation' } };
    }
  } catch (e: any) {
    return { status: 'failed', result: { error: e?.message ?? 'Execution failed' } };
  }
}

/**
 * For command/install approvals: poll the runner. When an install finishes, the changed
 * package.json / lockfile are written back to the project exactly once and committed.
 */
export async function refreshExecution(ownerId: string, approvalId: string) {
  const { data: ap } = await supabaseAdmin.from('approvals').select('*').eq('id', approvalId).eq('owner_id', ownerId).maybeSingle();
  if (!ap) throw new HttpError(404, 'Approval not found');
  if (ap.execution_status !== 'running') return ap;
  const jobId = (ap.execution_result as any)?.jobId;
  const j = await runnerRequest<{ status: string; logs?: string[]; error?: string; changedFiles?: Record<string, string> }>(
    'GET', `/jobs/${encodeURIComponent(jobId)}?projectId=${ap.project_id}`);
  if (!['done', 'failed'].includes(j.status)) {
    const { data } = await supabaseAdmin.from('approvals')
      .update({ execution_result: { jobId, logs: (j.logs ?? []).slice(-100), runnerStatus: j.status } }).eq('id', ap.id).select('*').single();
    return data ?? ap;
  }
  // Claim the finish atomically so changed files are applied only once.
  const finalStatus = j.status === 'done' ? 'done' : 'failed';
  const { data: claimed } = await supabaseAdmin.from('approvals')
    .update({ execution_status: finalStatus, execution_result: { jobId, logs: (j.logs ?? []).slice(-100), error: j.error } })
    .eq('id', ap.id).eq('execution_status', 'running').select('*').maybeSingle();
  if (!claimed) return ap;
  if (finalStatus === 'done' && j.changedFiles && Object.keys(j.changedFiles).length) {
    const actor = { type: 'ai' as const, label: ap.platform, connectorId: ap.connector_id ?? undefined };
    try {
      for (const [path, content] of Object.entries(j.changedFiles)) await writeFile(ap.project_id, path, content);
      await commit(ap.project_id, `Install ${ap.payload.package}`, actor);
    } catch (e: any) {
      const { data } = await supabaseAdmin.from('approvals')
        .update({ execution_status: 'failed', execution_result: { jobId, error: `Could not save results: ${e?.message}` } })
        .eq('id', ap.id).select('*').single();
      return data ?? claimed;
    }
  }
  await logActivity(ownerId, ap.project_id, { type: 'system', label: 'Runner' }, `execution.${finalStatus}`, { approvalId: ap.id, operation: ap.operation });
  return claimed;
}

export async function decide(ownerId: string, approvalId: string, decision: 'approve' | 'reject') {
  // Conditional update: only one decision can ever win, so an approval can't execute twice.
  const { data, error } = await supabaseAdmin.from('approvals')
    .update({ status: decision === 'approve' ? 'approved' : 'rejected', decided_at: new Date().toISOString() })
    .eq('id', approvalId).eq('owner_id', ownerId).eq('status', 'pending').select('*').maybeSingle();
  if (error) throw new HttpError(500, 'Could not update approval');
  if (!data) throw new HttpError(409, 'Approval not found or already decided');

  let final = data;
  if (decision === 'approve') {
    const r = await execute(data);
    const upd = await supabaseAdmin.from('approvals')
      .update({ execution_status: r.status, execution_result: r.result }).eq('id', approvalId).select('*').single();
    final = upd.data ?? data;
  }
  await logActivity(ownerId, data.project_id, { type: 'user', label: 'You' },
    decision === 'approve' ? 'approval.approved' : 'approval.rejected',
    { approvalId, operation: data.operation, paths: data.affected_paths, execution: final.execution_status });
  return final;
}
