import { createHash } from 'crypto';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { createTwoFilesPatch, diffLines } from 'diff';
import { config } from '../config';
import { s3, supabaseAdmin } from '../lib/clients';
import { HttpError } from '../lib/errors';
import { MAX_PROJECT_FILES, checkContent, safePath } from '../lib/paths';
import { DEFAULT_QUOTA, assertQuota, validateAtomicBatch } from '../lib/reliability';
import type { Actor } from './activity';

export interface FileRow { path: string; sha256: string; size_bytes: number; updated_at: string }
export type Manifest = Record<string, { sha256: string; size: number }>;
export interface VersionRow {
  id: string; project_id: string; number: number; message: string;
  author_type: string; author_label: string; manifest: Manifest; created_at: string;
}

const blobKey = (projectId: string, sha: string) => `projects/${projectId}/blobs/${sha}`;
const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

async function putBlob(projectId: string, content: string) {
  const sha = sha256(content);
  await s3.send(new PutObjectCommand({
    Bucket: config.BLOMP_S3_BUCKET, Key: blobKey(projectId, sha),
    Body: content, ContentType: 'text/plain; charset=utf-8',
  }));
  return sha;
}

export async function getBlob(projectId: string, sha: string): Promise<string> {
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: config.BLOMP_S3_BUCKET, Key: blobKey(projectId, sha) }));
    return await res.Body!.transformToString('utf-8');
  } catch {
    throw new HttpError(502, 'Storage read failed');
  }
}

export async function listFiles(projectId: string): Promise<FileRow[]> {
  const { data, error } = await supabaseAdmin
    .from('project_files').select('path, sha256, size_bytes, updated_at').eq('project_id', projectId).order('path');
  if (error) throw new HttpError(500, 'Could not list files');
  return data as FileRow[];
}

export async function readFile(projectId: string, path: string): Promise<string> {
  const p = safePath(path);
  const { data, error } = await supabaseAdmin
    .from('project_files').select('sha256').eq('project_id', projectId).eq('path', p).maybeSingle();
  if (error) throw new HttpError(500, 'Could not read file');
  if (!data) throw new HttpError(404, 'File not found', 'not_found');
  return getBlob(projectId, data.sha256);
}

export const changedLines = (a: string, b: string) =>
  diffLines(a, b).reduce((n, p) => (p.added || p.removed ? n + (p.count ?? 0) : n), 0);

export async function writeFile(projectId: string, path: string, content: string) {
  const p = safePath(path);
  checkContent(content);
  const { data: existing } = await supabaseAdmin
    .from('project_files').select('sha256, size_bytes').eq('project_id', projectId).eq('path', p).maybeSingle();
  if (!existing) {
    const { count } = await supabaseAdmin
      .from('project_files').select('path', { count: 'exact', head: true }).eq('project_id', projectId);
    if ((count ?? 0) >= MAX_PROJECT_FILES) throw new HttpError(413, `Project has the maximum of ${MAX_PROJECT_FILES} files`);
  }
  const { data: project } = await supabaseAdmin.from('projects').select('owner_id').eq('id', projectId).maybeSingle();
  const { data: quota } = project ? await supabaseAdmin.from('user_quotas').select('storage_bytes, max_files_per_project').eq('owner_id', project.owner_id).maybeSingle() : { data: null };
  if (!existing && quota?.max_files_per_project !== undefined) {
    const { count } = await supabaseAdmin.from('project_files').select('path', { count: 'exact', head: true }).eq('project_id', projectId);
    if ((count ?? 0) >= Number(quota.max_files_per_project)) throw new HttpError(413, 'Project file quota exceeded', 'file_quota_exceeded');
  }
  const { data: usage } = await supabaseAdmin.from('project_files').select('size_bytes').eq('project_id', projectId);
  const usedWithoutCurrent = (usage ?? []).reduce((n: number, f: any) => n + Number(f.size_bytes ?? 0), 0) - Number(existing?.size_bytes ?? 0);
  try {
    assertQuota(Math.max(0, usedWithoutCurrent), Buffer.byteLength(content, 'utf8'), Number(quota?.storage_bytes ?? DEFAULT_QUOTA.storageBytes));
  } catch (e: any) {
    if (e?.code === 'storage_quota_exceeded') throw new HttpError(413, 'Storage quota exceeded', e.code);
    throw e;
  }
  const sha = await putBlob(projectId, content);
  const { error } = await supabaseAdmin.from('project_files').upsert({
    project_id: projectId, path: p, sha256: sha, size_bytes: Buffer.byteLength(content, 'utf8'),
    updated_at: new Date().toISOString(),
  });
  if (error) throw new HttpError(500, 'Could not save file');
  await supabaseAdmin.from('projects').update({ updated_at: new Date().toISOString() }).eq('id', projectId);
  return { path: p, sha256: sha, created: !existing };
}

/**
 * Applies several file updates as one recoverable unit. Blobs are immutable, so
 * storage writes happen first; the project index is updated in one upsert and
 * restored to its previous affected rows if the index operation fails.
 */
export async function writeFilesAtomic(projectId: string, entries: Record<string, string>) {
  const normalized = Object.entries(entries).map(([path, content]) => ({ path: safePath(path), content: checkContent(content) }));
  if (!normalized.length) return [];
  try { validateAtomicBatch(normalized.map((x) => x.path)); } catch { throw new HttpError(400, 'Duplicate file paths in atomic write'); }
  const paths = normalized.map((x) => x.path);
  const { data: before, error: readError } = await supabaseAdmin.from('project_files').select('project_id, path, sha256, size_bytes, updated_at').eq('project_id', projectId).in('path', paths);
  if (readError) throw new HttpError(500, 'Could not prepare atomic write');
  const { data: project } = await supabaseAdmin.from('projects').select('owner_id').eq('id', projectId).maybeSingle();
  const { data: quota } = project ? await supabaseAdmin.from('user_quotas').select('storage_bytes, max_files_per_project').eq('owner_id', project.owner_id).maybeSingle() : { data: null };
  const oldAffected = new Map((before ?? []).map((f: any) => [f.path, Number(f.size_bytes)]));
  const { count: fileCount } = await supabaseAdmin.from('project_files').select('path', { count: 'exact', head: true }).eq('project_id', projectId);
  const newFileCount = paths.filter((p) => !oldAffected.has(p)).length;
  const maxFiles = Number(quota?.max_files_per_project ?? MAX_PROJECT_FILES);
  if ((fileCount ?? 0) + newFileCount > maxFiles) throw new HttpError(413, 'Project file quota exceeded', 'file_quota_exceeded');
  const { data: usage } = await supabaseAdmin.from('project_files').select('size_bytes').eq('project_id', projectId);
  const usedWithoutAffected = (usage ?? []).reduce((n: number, f: any) => n + Number(f.size_bytes ?? 0), 0) - [...oldAffected.values()].reduce((n, x) => n + x, 0);
  const incomingBytes = normalized.reduce((n, x) => n + Buffer.byteLength(x.content, 'utf8'), 0);
  try { assertQuota(Math.max(0, usedWithoutAffected), incomingBytes, Number(quota?.storage_bytes ?? DEFAULT_QUOTA.storageBytes)); }
  catch (e: any) { if (e?.code === 'storage_quota_exceeded') throw new HttpError(413, 'Storage quota exceeded', e.code); throw e; }
  const blobs: Record<string, string> = {};
  for (const item of normalized) blobs[item.path] = await putBlob(projectId, item.content);
  const rows = normalized.map((item) => ({ project_id: projectId, path: item.path, sha256: blobs[item.path], size_bytes: Buffer.byteLength(item.content, 'utf8'), updated_at: new Date().toISOString() }));
  const { error } = await supabaseAdmin.from('project_files').upsert(rows);
  if (!error) {
    const { error: projectError } = await supabaseAdmin.from('projects').update({ updated_at: new Date().toISOString() }).eq('id', projectId);
    if (projectError) throw new HttpError(500, 'Files saved but project metadata update failed; reconciliation required');
    return rows;
  }
  // Recover the affected index rows. Blobs are content-addressed and harmless if orphaned.
  const { error: deleteError } = await supabaseAdmin.from('project_files').delete().eq('project_id', projectId).in('path', paths);
  const { error: restoreError } = before?.length
    ? await supabaseAdmin.from('project_files').upsert(before)
    : { error: null };
  if (deleteError || restoreError) {
    throw new HttpError(500, `Atomic file write failed and rollback was incomplete (${deleteError?.message ?? restoreError?.message ?? 'unknown rollback error'}); reconciliation required`);
  }
  throw new HttpError(500, 'Atomic file write failed; previous files were restored');
}

export async function deleteFile(projectId: string, path: string) {
  const p = safePath(path);
  const { data, error } = await supabaseAdmin
    .from('project_files').delete().eq('project_id', projectId).eq('path', p).select('path');
  if (error) throw new HttpError(500, 'Could not delete file');
  if (!data?.length) throw new HttpError(404, 'File not found');
  await supabaseAdmin.from('projects').update({ updated_at: new Date().toISOString() }).eq('id', projectId);
}

export async function renameFile(projectId: string, from: string, to: string) {
  const f = safePath(from), t = safePath(to);
  const { data: src } = await supabaseAdmin
    .from('project_files').select('sha256, size_bytes').eq('project_id', projectId).eq('path', f).maybeSingle();
  if (!src) throw new HttpError(404, 'File not found');
  const { data: dst } = await supabaseAdmin
    .from('project_files').select('path').eq('project_id', projectId).eq('path', t).maybeSingle();
  if (dst) throw new HttpError(409, 'Destination already exists');
  const { error } = await supabaseAdmin.from('project_files').insert({
    project_id: projectId, path: t, sha256: src.sha256, size_bytes: src.size_bytes,
  });
  if (error) throw new HttpError(500, 'Could not rename file');
  await supabaseAdmin.from('project_files').delete().eq('project_id', projectId).eq('path', f);
}

export async function collectContents(projectId: string, maxBytes = 10_000_000): Promise<Record<string, string>> {
  const files = await listFiles(projectId);
  const total = files.reduce((n, f) => n + f.size_bytes, 0);
  if (total > maxBytes) throw new HttpError(413, 'Project is too large for this operation');
  const out: Record<string, string> = {};
  for (let i = 0; i < files.length; i += 8) {
    const batch = files.slice(i, i + 8);
    const texts = await Promise.all(batch.map((f) => getBlob(projectId, f.sha256)));
    batch.forEach((f, j) => { out[f.path] = texts[j]; });
  }
  return out;
}

export async function searchFiles(projectId: string, query: string, limit = 50) {
  const q = query.toLowerCase();
  const contents = await collectContents(projectId);
  const hits: { path: string; line: number; text: string }[] = [];
  for (const [path, text] of Object.entries(contents)) {
    const lines = text.split('\n');
    for (let i = 0; i < lines.length && hits.length < limit; i++) {
      if (lines[i].toLowerCase().includes(q)) hits.push({ path, line: i + 1, text: lines[i].slice(0, 200) });
    }
    if (hits.length >= limit) break;
  }
  return hits;
}

/* ---------- versions ---------- */

const sortManifest = (m: Manifest): Manifest =>
  Object.fromEntries(Object.entries(m).sort(([a], [b]) => (a < b ? -1 : 1)));

export async function latestVersion(projectId: string): Promise<VersionRow | null> {
  const { data, error } = await supabaseAdmin
    .from('versions').select('*').eq('project_id', projectId).order('number', { ascending: false }).limit(1).maybeSingle();
  if (error) throw new HttpError(500, 'Could not read versions');
  return (data as VersionRow) ?? null;
}

/** Snapshot the current file index as a new version. No-op if nothing changed since the last one. */
export async function commit(projectId: string, message: string, author: Actor): Promise<VersionRow> {
  const files = await listFiles(projectId);
  const manifest = sortManifest(Object.fromEntries(files.map((f) => [f.path, { sha256: f.sha256, size: f.size_bytes }])));
  for (let attempt = 0; attempt < 3; attempt++) {
    const latest = await latestVersion(projectId);
    if (latest && JSON.stringify(sortManifest(latest.manifest)) === JSON.stringify(manifest)) return latest;
    const { data, error } = await supabaseAdmin.from('versions').insert({
      project_id: projectId, number: (latest?.number ?? 0) + 1, message: message.slice(0, 200),
      author_type: author.type, author_label: author.label, manifest,
    }).select('*').single();
    if (!error) return data as VersionRow;
    if (error.code !== '23505') throw new HttpError(500, 'Could not create version');
  }
  throw new HttpError(409, 'Version conflict, please retry');
}

export async function listVersions(projectId: string) {
  const { data, error } = await supabaseAdmin
    .from('versions').select('id, number, message, author_type, author_label, created_at, manifest')
    .eq('project_id', projectId).order('number', { ascending: false }).limit(200);
  if (error) throw new HttpError(500, 'Could not list versions');
  return (data ?? []).map((v: any) => ({ ...v, file_count: Object.keys(v.manifest).length, manifest: undefined }));
}

async function getVersion(projectId: string, n: number): Promise<VersionRow> {
  const { data, error } = await supabaseAdmin
    .from('versions').select('*').eq('project_id', projectId).eq('number', n).maybeSingle();
  if (error) throw new HttpError(500, 'Could not read version');
  if (!data) throw new HttpError(404, 'Version not found');
  return data as VersionRow;
}

export async function diffVersions(projectId: string, to: number, from: number) {
  const a: Manifest = from > 0 ? (await getVersion(projectId, from)).manifest : {};
  const b: Manifest = (await getVersion(projectId, to)).manifest;
  const paths = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const changed = paths.filter((p) => a[p]?.sha256 !== b[p]?.sha256).slice(0, 200);
  const out = [];
  for (const path of changed) {
    const before = a[path] ? await getBlob(projectId, a[path].sha256) : '';
    const after = b[path] ? await getBlob(projectId, b[path].sha256) : '';
    let additions = 0, deletions = 0;
    for (const part of diffLines(before, after)) {
      if (part.added) additions += part.count ?? 0;
      if (part.removed) deletions += part.count ?? 0;
    }
    out.push({
      path, status: !a[path] ? 'added' : !b[path] ? 'removed' : 'modified',
      additions, deletions, patch: createTwoFilesPatch(`v${from}/${path}`, `v${to}/${path}`, before, after, '', '', { context: 3 }),
    });
  }
  return out;
}

export async function fileHistory(projectId: string, path: string) {
  const p = safePath(path);
  const { data, error } = await supabaseAdmin
    .from('versions').select('number, message, author_type, author_label, created_at, manifest')
    .eq('project_id', projectId).order('number', { ascending: true });
  if (error) throw new HttpError(500, 'Could not read history');
  const out: any[] = [];
  let prev: string | undefined;
  for (const v of (data ?? []) as VersionRow[]) {
    const cur = v.manifest[p]?.sha256;
    if (cur !== prev) {
      out.push({
        version: v.number, status: !prev ? 'added' : !cur ? 'removed' : 'modified', sha256: cur ?? null,
        message: v.message, author_type: v.author_type, author_label: v.author_label, created_at: v.created_at,
      });
    }
    prev = cur;
  }
  return out.reverse();
}

/** Non-destructive rollback: makes the index match version N, then records that as a NEW version. */
export async function restoreVersion(projectId: string, n: number, author: Actor) {
  const v = await getVersion(projectId, n);
  const current = await listFiles(projectId);
  const rows = Object.entries(v.manifest).map(([path, m]) => ({
    project_id: projectId, path, sha256: m.sha256, size_bytes: m.size, updated_at: new Date().toISOString(),
  }));
  if (rows.length) {
    const { error } = await supabaseAdmin.from('project_files').upsert(rows);
    if (error) throw new HttpError(500, 'Restore failed');
  }
  const toDelete = current.map((f) => f.path).filter((p) => !v.manifest[p]);
  if (toDelete.length) {
    const { error } = await supabaseAdmin.from('project_files').delete().eq('project_id', projectId).in('path', toDelete);
    if (error) throw new HttpError(500, 'Restore failed');
  }
  return commit(projectId, `Restore to v${n}`, author);
}

/** Restore one file from a historical version without changing unrelated files. */
export async function restoreFile(projectId: string, path: string, n: number, author: Actor) {
  const p = safePath(path);
  const v = await getVersion(projectId, n);
  const entry = v.manifest[p];
  if (entry) {
    const { error } = await supabaseAdmin.from('project_files').upsert({
      project_id: projectId, path: p, sha256: entry.sha256, size_bytes: entry.size, updated_at: new Date().toISOString(),
    });
    if (error) throw new HttpError(500, 'File rollback failed');
  } else {
    const { error } = await supabaseAdmin.from('project_files').delete().eq('project_id', projectId).eq('path', p);
    if (error) throw new HttpError(500, 'File rollback failed');
  }
  return commit(projectId, `Restore ${p} from v${n}`, author);
}

/** Removes the stored blob; only used if a project is permanently purged. */
export async function deleteBlob(projectId: string, sha: string) {
  await s3.send(new DeleteObjectCommand({ Bucket: config.BLOMP_S3_BUCKET, Key: blobKey(projectId, sha) }));
}
