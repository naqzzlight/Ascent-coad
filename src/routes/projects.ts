import { Router } from 'express';
import { zipSync, strToU8 } from 'fflate';
import { z } from 'zod';
import { supabaseAdmin } from '../lib/clients';
import { HttpError, asyncHandler } from '../lib/errors';
import { checkContent, safePath } from '../lib/paths';
import { requireUser } from '../middleware/auth';
import { logActivity } from '../services/activity';
import {
  collectContents, commit, deleteFile, diffVersions, fileHistory, listFiles, listVersions,
  readFile, renameFile, restoreFile, restoreVersion, searchFiles, writeFile,
} from '../services/files';
import { createBackup, listBackups, restoreBackup } from '../services/backups';
import { getOwnedProject } from '../services/projects';
import { startBuild, latestBuild, listBuilds } from '../services/builds';
import { runnerConfigured } from '../services/runner';

export const projectsRouter = Router();
projectsRouter.use(requireUser);
const you = { type: 'user' as const, label: 'You' };
const int = (v: unknown, d?: number) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) { if (d !== undefined) return d; throw new HttpError(400, 'Invalid number'); }
  return n;
};

projectsRouter.get('/', asyncHandler(async (req, res) => {
  const { data, error } = await supabaseAdmin.from('projects').select('id, name, description, created_at, updated_at')
    .eq('owner_id', req.user!.id).is('deleted_at', null).order('updated_at', { ascending: false });
  if (error) throw new HttpError(500, 'Could not list projects');
  res.json(data);
}));

projectsRouter.post('/', asyncHandler(async (req, res) => {
  const b = z.object({ name: z.string().trim().min(1).max(80), description: z.string().max(500).default('') }).parse(req.body);
  const { data: quota } = await supabaseAdmin.from('user_quotas').select('max_projects').eq('owner_id', req.user!.id).maybeSingle();
  const { count } = await supabaseAdmin.from('projects').select('id', { count: 'exact', head: true }).eq('owner_id', req.user!.id).is('deleted_at', null);
  if ((count ?? 0) >= Number(quota?.max_projects ?? 50)) throw new HttpError(409, 'Project quota exceeded', 'project_quota_exceeded');
  const { data, error } = await supabaseAdmin.from('projects').insert({ owner_id: req.user!.id, ...b }).select('*').single();
  if (error) throw new HttpError(500, 'Could not create project');
  await logActivity(req.user!.id, data.id, you, 'project.created', { name: b.name });
  res.status(201).json(data);
}));

projectsRouter.get('/:id', asyncHandler(async (req, res) => res.json(await getOwnedProject(req.user!.id, req.params.id))));

projectsRouter.patch('/:id', asyncHandler(async (req, res) => {
  await getOwnedProject(req.user!.id, req.params.id);
  const b = z.object({ name: z.string().trim().min(1).max(80).optional(), description: z.string().max(500).optional() }).parse(req.body);
  const { data, error } = await supabaseAdmin.from('projects').update({ ...b, updated_at: new Date().toISOString() })
    .eq('id', req.params.id).select('*').single();
  if (error) throw new HttpError(500, 'Could not update project');
  res.json(data);
}));

// Soft delete: files and versions stay in storage so it can be recovered by an operator.
projectsRouter.delete('/:id', asyncHandler(async (req, res) => {
  await getOwnedProject(req.user!.id, req.params.id);
  await supabaseAdmin.from('projects').update({ deleted_at: new Date().toISOString() }).eq('id', req.params.id);
  await supabaseAdmin.from('connectors').update({
    project_ids: [], // connectors lose access immediately
  }).eq('owner_id', req.user!.id).contains('project_ids', [req.params.id]);
  await logActivity(req.user!.id, req.params.id, you, 'project.deleted');
  res.status(204).end();
}));

/* ---- files ---- */
projectsRouter.get('/:id/files', asyncHandler(async (req, res) => {
  await getOwnedProject(req.user!.id, req.params.id);
  res.json(await listFiles(req.params.id));
}));

projectsRouter.get('/:id/files/content', asyncHandler(async (req, res) => {
  await getOwnedProject(req.user!.id, req.params.id);
  res.json({ path: safePath(req.query.path), content: await readFile(req.params.id, String(req.query.path)) });
}));

projectsRouter.put('/:id/files/content', asyncHandler(async (req, res) => {
  await getOwnedProject(req.user!.id, req.params.id);
  const b = z.object({ path: z.string(), content: z.string(), message: z.string().max(200).optional() }).parse(req.body);
  checkContent(b.content);
  const f = await writeFile(req.params.id, b.path, b.content);
  const v = await commit(req.params.id, b.message || `Edit ${f.path}`, you);
  await logActivity(req.user!.id, req.params.id, you, 'file.write', { path: f.path, version: v.number });
  res.json({ path: f.path, version: v.number });
}));

projectsRouter.delete('/:id/files/content', asyncHandler(async (req, res) => {
  await getOwnedProject(req.user!.id, req.params.id);
  const path = safePath(req.query.path);
  await deleteFile(req.params.id, path);
  const v = await commit(req.params.id, `Delete ${path}`, you);
  await logActivity(req.user!.id, req.params.id, you, 'file.delete', { path, version: v.number });
  res.json({ version: v.number });
}));

projectsRouter.post('/:id/files/rename', asyncHandler(async (req, res) => {
  await getOwnedProject(req.user!.id, req.params.id);
  const b = z.object({ from: z.string(), to: z.string() }).parse(req.body);
  await renameFile(req.params.id, b.from, b.to);
  const v = await commit(req.params.id, `Rename ${b.from} to ${b.to}`, you);
  res.json({ version: v.number });
}));

projectsRouter.get('/:id/search', asyncHandler(async (req, res) => {
  await getOwnedProject(req.user!.id, req.params.id);
  const q = z.string().min(1).max(200).parse(req.query.q);
  res.json(await searchFiles(req.params.id, q));
}));

/* ---- versions / history ---- */
projectsRouter.get('/:id/versions', asyncHandler(async (req, res) => {
  await getOwnedProject(req.user!.id, req.params.id);
  res.json(await listVersions(req.params.id));
}));

projectsRouter.get('/:id/versions/:n/diff', asyncHandler(async (req, res) => {
  await getOwnedProject(req.user!.id, req.params.id);
  const to = int(req.params.n);
  res.json(await diffVersions(req.params.id, to, int(req.query.against, Math.max(to - 1, 0))));
}));

projectsRouter.post('/:id/versions/:n/restore', asyncHandler(async (req, res) => {
  await getOwnedProject(req.user!.id, req.params.id);
  await createBackup(req.user!.id, req.params.id, `before-restore-v${req.params.n}`);
  const v = await restoreVersion(req.params.id, int(req.params.n), you);
  await logActivity(req.user!.id, req.params.id, you, 'version.restored', { from: int(req.params.n), newVersion: v.number });
  res.json({ version: v.number });
}));

projectsRouter.post('/:id/files/rollback', asyncHandler(async (req, res) => {
  await getOwnedProject(req.user!.id, req.params.id);
  const b = z.object({ path: z.string(), version: z.coerce.number().int().nonnegative() }).parse(req.body);
  await createBackup(req.user!.id, req.params.id, `before-file-rollback-${b.path}`);
  const v = await restoreFile(req.params.id, b.path, b.version, you);
  await logActivity(req.user!.id, req.params.id, you, 'file.rolled_back', { path: b.path, from: b.version, newVersion: v.number });
  res.json({ path: b.path, version: v.number });
}));

projectsRouter.get('/:id/backups', asyncHandler(async (req, res) => {
  await getOwnedProject(req.user!.id, req.params.id);
  res.json(await listBackups(req.user!.id, req.params.id));
}));

projectsRouter.post('/:id/backups', asyncHandler(async (req, res) => {
  await getOwnedProject(req.user!.id, req.params.id);
  const reason = z.object({ reason: z.string().trim().max(80).optional() }).parse(req.body ?? {}).reason ?? 'manual';
  const backup = await createBackup(req.user!.id, req.params.id, reason);
  await logActivity(req.user!.id, req.params.id, you, 'backup.created', { backupId: backup.id, reason });
  res.status(201).json(backup);
}));

projectsRouter.post('/:id/backups/:backupId/restore', asyncHandler(async (req, res) => {
  await getOwnedProject(req.user!.id, req.params.id);
  await createBackup(req.user!.id, req.params.id, 'before-backup-restore');
  const v = await restoreBackup(req.user!.id, req.params.id, req.params.backupId, you);
  await logActivity(req.user!.id, req.params.id, you, 'backup.restored', { backupId: req.params.backupId, newVersion: v.number });
  res.json({ version: v.number });
}));

projectsRouter.get('/:id/history', asyncHandler(async (req, res) => {
  await getOwnedProject(req.user!.id, req.params.id);
  res.json(await fileHistory(req.params.id, String(req.query.path ?? '')));
}));

projectsRouter.get('/:id/activity', asyncHandler(async (req, res) => {
  await getOwnedProject(req.user!.id, req.params.id);
  const { data, error } = await supabaseAdmin.from('activity')
    .select('id, actor_type, actor_label, action, detail, created_at')
    .eq('project_id', req.params.id).order('created_at', { ascending: false }).limit(100);
  if (error) throw new HttpError(500, 'Could not read activity');
  res.json(data);
}));

/* ---- export ---- */
projectsRouter.get('/:id/export', asyncHandler(async (req, res) => {
  const p = await getOwnedProject(req.user!.id, req.params.id);
  const contents = await collectContents(req.params.id, 50_000_000);
  const zip = zipSync(Object.fromEntries(Object.entries(contents).map(([k, v]) => [k, strToU8(v)])));
  await logActivity(req.user!.id, req.params.id, you, 'project.exported');
  const safeName = p.name.replace(/[^a-z0-9-_]+/gi, '_').slice(0, 60) || 'project';
  res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${safeName}.zip"` });
  res.send(Buffer.from(zip));
}));

/* ---- stats ---- */
projectsRouter.get('/:id/stats', asyncHandler(async (req, res) => {
  await getOwnedProject(req.user!.id, req.params.id);
  const files = await listFiles(req.params.id);
  const [versions, pending, last] = await Promise.all([
    supabaseAdmin.from('versions').select('id', { count: 'exact', head: true }).eq('project_id', req.params.id),
    supabaseAdmin.from('approvals').select('id', { count: 'exact', head: true }).eq('project_id', req.params.id).eq('status', 'pending'),
    supabaseAdmin.from('activity').select('created_at').eq('project_id', req.params.id).order('created_at', { ascending: false }).limit(1).maybeSingle(),
  ]);
  const byExt: Record<string, number> = {};
  for (const f of files) { const m = /\.([a-z0-9]+)$/i.exec(f.path); const k = m ? m[1].toLowerCase() : 'other'; byExt[k] = (byExt[k] ?? 0) + 1; }
  res.json({
    fileCount: files.length, totalBytes: files.reduce((n, f) => n + f.size_bytes, 0), filesByExtension: byExt,
    versionCount: versions.count ?? 0, pendingApprovals: pending.count ?? 0, lastActivityAt: last.data?.created_at ?? null,
  });
}));

/* ---- preview (builds run ONLY in the external isolated runner) ---- */
const requireRunner = (res: any) => {
  if (runnerConfigured()) return false;
  res.status(501).json({ status: 'not_configured', message: 'Preview runner is not configured. See docs/RUNNER.md.' });
  return true;
};

projectsRouter.post('/:id/preview/build', asyncHandler(async (req, res) => {
  await getOwnedProject(req.user!.id, req.params.id);
  if (requireRunner(res)) return;
  res.status(202).json(await startBuild(req.user!.id, req.params.id, you));
}));

// Poll this for build progress, build errors, logs and the preview URL.
projectsRouter.get('/:id/preview', asyncHandler(async (req, res) => {
  await getOwnedProject(req.user!.id, req.params.id);
  if (requireRunner(res)) return;
  res.json((await latestBuild(req.params.id)) ?? { status: 'none' });
}));

projectsRouter.get('/:id/preview/builds', asyncHandler(async (req, res) => {
  await getOwnedProject(req.user!.id, req.params.id);
  res.json(await listBuilds(req.params.id));
}));

projectsRouter.get('/:id/preview/errors', asyncHandler(async (req, res) => {
  await getOwnedProject(req.user!.id, req.params.id);
  const { data, error } = await supabaseAdmin.from('preview_errors').select('*')
    .eq('owner_id', req.user!.id).eq('project_id', req.params.id).order('created_at', { ascending: false }).limit(200);
  if (error) throw new HttpError(500, 'Could not list preview errors');
  res.json(data ?? []);
}));

projectsRouter.post('/:id/preview/errors', asyncHandler(async (req, res) => {
  await getOwnedProject(req.user!.id, req.params.id);
  const b = z.object({ buildId: z.string().uuid().optional(), type: z.string().trim().max(40).default('runtime'), message: z.string().trim().min(1).max(1000), file: z.string().max(300).optional(), line: z.number().int().positive().optional(), column: z.number().int().positive().optional(), detail: z.record(z.string(), z.unknown()).default({}) }).parse(req.body);
  const { data, error } = await supabaseAdmin.from('preview_errors').insert({ owner_id: req.user!.id, project_id: req.params.id, build_id: b.buildId ?? null, error_type: b.type, message: b.message, file: b.file ?? null, line: b.line ?? null, column_number: b.column ?? null, detail: b.detail }).select('*').single();
  if (error) throw new HttpError(500, 'Could not record preview error');
  await logActivity(req.user!.id, req.params.id, you, 'preview.error_reported', { errorId: data.id, type: b.type });
  res.status(201).json(data);
}));
