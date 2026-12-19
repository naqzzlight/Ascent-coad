import { Router } from 'express';
import { createTwoFilesPatch } from 'diff';
import { z } from 'zod';
import { supabaseAdmin } from '../lib/clients';
import { HttpError, asyncHandler } from '../lib/errors';
import { requireUser } from '../middleware/auth';
import { decide, refreshExecution } from '../services/approvals';
import { readFile } from '../services/files';
import { runnerConfigured } from '../services/runner';

export const approvalsRouter = Router();
approvalsRouter.use(requireUser);

const COLS = 'id, project_id, connector_id, platform, operation, payload, affected_paths, risk, risk_reason, summary, status, execution_status, execution_result, execution_key, execution_attempts, execution_started_at, execution_finished_at, execution_last_error, created_at, decided_at';
// Lists omit the (possibly large) proposed file body; the detail endpoint returns it as a diff.
const slim = (a: any) => (a.operation === 'write_file' ? { ...a, payload: { ...a.payload, content: undefined } } : a);

approvalsRouter.get('/', asyncHandler(async (req, res) => {
  const status = z.enum(['pending', 'approved', 'rejected']).optional().parse(req.query.status);
  let q = supabaseAdmin.from('approvals').select(COLS).eq('owner_id', req.user!.id).order('created_at', { ascending: false }).limit(100);
  if (status) q = q.eq('status', status);
  const { data, error } = await q;
  if (error) throw new HttpError(500, 'Could not list approvals');
  res.json((data ?? []).map(slim));
}));

// Detail: proposed changes as a unified diff, plus live execution state for command/install jobs.
approvalsRouter.get('/:id', asyncHandler(async (req, res) => {
  let { data } = await supabaseAdmin.from('approvals').select(COLS).eq('id', req.params.id).eq('owner_id', req.user!.id).maybeSingle();
  if (!data) throw new HttpError(404, 'Approval not found');
  if (data.execution_status === 'running' && runnerConfigured()) {
    data = await refreshExecution(req.user!.id, data.id).catch(() => data);
  }
  let diff: string | null = null;
  if (data!.operation === 'write_file') {
    let before = '';
    try {
      before = await readFile(data!.project_id, data!.payload.path);
    } catch (e: any) {
      if (!(e?.status === 404 && e?.code === 'not_found')) throw e;
      // A confirmed missing file is a new-file diff. Storage/database errors must surface.
    }
    diff = createTwoFilesPatch(`a/${data!.payload.path}`, `b/${data!.payload.path}`, before, data!.payload.content ?? '', '', '', { context: 3 });
  }
  res.json({ ...slim(data), diff });
}));

approvalsRouter.post('/:id/approve', asyncHandler(async (req, res) => res.json(slim(await decide(req.user!.id, req.params.id, 'approve')))));
approvalsRouter.post('/:id/reject', asyncHandler(async (req, res) => res.json(slim(await decide(req.user!.id, req.params.id, 'reject')))));
