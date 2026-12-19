import { Router } from 'express';
import { supabaseAdmin } from '../lib/clients';
import { HttpError, asyncHandler } from '../lib/errors';
import { requireUser } from '../middleware/auth';

export const dashboardRouter = Router();

dashboardRouter.get('/', requireUser, asyncHandler(async (req, res) => {
  const uid = req.user!.id;
  const projects = await supabaseAdmin.from('projects').select('id, name, updated_at').eq('owner_id', uid).is('deleted_at', null)
    .order('updated_at', { ascending: false });
  if (projects.error) throw new HttpError(500, 'Dashboard failed');
  const ids = (projects.data ?? []).map((p) => p.id);

  const [pending, connectors, activity, files] = await Promise.all([
    supabaseAdmin.from('approvals').select('id', { count: 'exact', head: true }).eq('owner_id', uid).eq('status', 'pending'),
    supabaseAdmin.from('connectors').select('id, platform, label, last_used_at').eq('owner_id', uid).is('revoked_at', null),
    supabaseAdmin.from('activity').select('id, project_id, actor_type, actor_label, action, detail, created_at')
      .eq('owner_id', uid).order('created_at', { ascending: false }).limit(15),
    ids.length ? supabaseAdmin.from('project_files').select('size_bytes').in('project_id', ids) : Promise.resolve({ data: [] as any[] }),
  ]);

  res.json({
    user: req.user,
    projectCount: ids.length,
    recentProjects: (projects.data ?? []).slice(0, 6),
    pendingApprovals: pending.count ?? 0,
    connectors: connectors.data ?? [],
    recentActivity: activity.data ?? [],
    storageBytes: (files.data ?? []).reduce((n: number, f: any) => n + f.size_bytes, 0),
  });
}));

dashboardRouter.get('/audit', requireUser, asyncHandler(async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
  const { data, error } = await supabaseAdmin.from('audit_logs')
    .select('id, project_id, connector_id, actor_type, actor_label, action, detail, created_at')
    .eq('owner_id', req.user!.id).order('created_at', { ascending: false }).limit(limit);
  if (error) throw new HttpError(500, 'Could not read audit log');
  res.json(data ?? []);
}));
