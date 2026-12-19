import { mkdir, readFile, rename, writeFile } from 'fs/promises';
import path from 'path';

export type DurableJob = {
  id: string; status: string; dir: string; projectId: string; type: string; logs: string[];
  createdAt: number; error?: string; previewDir?: string; changedFiles?: Record<string, string>;
  command?: string; pkg?: string;
};
export type DurableSnapshot = { jobs: Record<string, DurableJob>; queue: string[] };
const ACTIVE = new Set(['queued', 'installing', 'building', 'running']);

/** Jobs interrupted during a process crash are safely re-queued against their existing workdir. */
export function recoverSnapshot(snapshot: DurableSnapshot): DurableSnapshot {
  const jobs: Record<string, DurableJob> = {};
  for (const [id, raw] of Object.entries(snapshot.jobs ?? {})) {
    const job = { ...raw, logs: Array.isArray(raw.logs) ? raw.logs.slice(-500) : [] };
    if (ACTIVE.has(job.status)) job.status = 'queued';
    jobs[id] = job;
  }
  const queue = [...new Set((snapshot.queue ?? []).filter((id) => jobs[id] && jobs[id].status === 'queued'))];
  for (const [id, job] of Object.entries(jobs)) if (job.status === 'queued' && !queue.includes(id)) queue.push(id);
  return { jobs, queue };
}

export async function loadSnapshot(file: string): Promise<DurableSnapshot> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as DurableSnapshot;
    return recoverSnapshot(parsed);
  } catch {
    return { jobs: {}, queue: [] };
  }
}

/** Atomic replace prevents a crash from leaving a half-written state file. */
export async function saveSnapshot(file: string, snapshot: DurableSnapshot) {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(snapshot), { mode: 0o600 });
  await rename(temp, file);
}
