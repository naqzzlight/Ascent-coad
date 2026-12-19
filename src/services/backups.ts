import { supabaseAdmin } from '../lib/clients';
import { HttpError } from '../lib/errors';
import { commit, listFiles, latestVersion, type Manifest } from './files';
import type { Actor } from './activity';

export async function createBackup(ownerId: string, projectId: string, reason = 'manual') {
  const [files, version] = await Promise.all([listFiles(projectId), latestVersion(projectId)]);
  const manifest: Manifest = Object.fromEntries(files.map((f) => [f.path, { sha256: f.sha256, size: f.size_bytes }]));
  const { data, error } = await supabaseAdmin.from('project_backups').insert({
    owner_id: ownerId, project_id: projectId, version_number: version?.number ?? null,
    reason: reason.slice(0, 80), manifest, file_count: files.length,
    size_bytes: files.reduce((n, f) => n + f.size_bytes, 0),
  }).select('id, project_id, version_number, reason, file_count, size_bytes, created_at').single();
  if (error || !data) throw new HttpError(500, 'Could not create backup');
  return data;
}

export async function listBackups(ownerId: string, projectId: string) {
  const { data, error } = await supabaseAdmin.from('project_backups')
    .select('id, project_id, version_number, reason, file_count, size_bytes, created_at')
    .eq('owner_id', ownerId).eq('project_id', projectId).order('created_at', { ascending: false }).limit(100);
  if (error) throw new HttpError(500, 'Could not list backups');
  return data ?? [];
}

export async function restoreBackup(ownerId: string, projectId: string, backupId: string, actor: Actor) {
  const { data: backup, error } = await supabaseAdmin.from('project_backups').select('*')
    .eq('id', backupId).eq('owner_id', ownerId).eq('project_id', projectId).maybeSingle();
  if (error || !backup) throw new HttpError(404, 'Backup not found');
  const current = await listFiles(projectId);
  const rows = Object.entries(backup.manifest as Manifest).map(([path, m]) => ({
    project_id: projectId, path, sha256: m.sha256, size_bytes: m.size, updated_at: new Date().toISOString(),
  }));
  if (rows.length) {
    const { error: upsertError } = await supabaseAdmin.from('project_files').upsert(rows);
    if (upsertError) throw new HttpError(500, 'Backup restore failed');
  }
  const toDelete = current.map((f) => f.path).filter((p) => !(backup.manifest as Manifest)[p]);
  if (toDelete.length) {
    const { error: deleteError } = await supabaseAdmin.from('project_files').delete().eq('project_id', projectId).in('path', toDelete);
    if (deleteError) throw new HttpError(500, 'Backup restore failed');
  }
  return commit(projectId, `Restore backup ${backupId}`, actor);
}
