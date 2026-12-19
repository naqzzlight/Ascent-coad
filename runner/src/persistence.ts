import { mkdir, open, readFile, rename, writeFile, copyFile, unlink } from 'fs/promises';
import path from 'path';

export type JobType = 'build' | 'command' | 'install';
export type JobStatus = 'queued' | 'installing' | 'building' | 'running' | 'ready' | 'done' | 'failed' | 'reconciliation_required';
export type DurableJob = {
  id: string; status: JobStatus; dir: string; projectId: string; type: JobType; logs: string[];
  createdAt: number; error?: string; previewDir?: string; changedFiles?: Record<string, string>;
  command?: string; pkg?: string; executionKey?: string;
};
export type DurableSnapshot = { version?: 1; jobs: Record<string, DurableJob>; queue: string[] };

const RETRYABLE_AFTER_RESTART = new Set<JobType>(['build', 'install']);
const VALID_STATUS = new Set<JobStatus>(['queued', 'installing', 'building', 'running', 'ready', 'done', 'failed', 'reconciliation_required']);

function validJob(id: string, raw: unknown): raw is DurableJob {
  if (!raw || typeof raw !== 'object') return false;
  const j = raw as Partial<DurableJob>;
  return j.id === id && typeof j.projectId === 'string' && typeof j.dir === 'string' &&
    typeof j.createdAt === 'number' && Number.isFinite(j.createdAt) &&
    typeof j.type === 'string' && ['build', 'command', 'install'].includes(j.type) &&
    typeof j.status === 'string' && VALID_STATUS.has(j.status as JobStatus) && Array.isArray(j.logs) &&
    (j.command === undefined || typeof j.command === 'string') &&
    (j.pkg === undefined || typeof j.pkg === 'string');
}

export function validateSnapshot(value: unknown): value is DurableSnapshot {
  if (!value || typeof value !== 'object') return false;
  const s = value as Partial<DurableSnapshot>;
  return !!s.jobs && typeof s.jobs === 'object' && !Array.isArray(s.jobs) &&
    Object.entries(s.jobs).every(([id, job]) => validJob(id, job)) &&
    Array.isArray(s.queue) && s.queue.every((id) => typeof id === 'string');
}

/** Only repeatable install/build jobs are requeued. Command execution is ambiguous after a crash. */
export function recoverSnapshot(snapshot: DurableSnapshot): DurableSnapshot {
  const jobs: Record<string, DurableJob> = {};
  for (const [id, raw] of Object.entries(snapshot.jobs)) {
    const job: DurableJob = { ...raw, logs: raw.logs.slice(-500) };
    if (['installing', 'building'].includes(job.status)) {
      if (RETRYABLE_AFTER_RESTART.has(job.type)) job.status = 'queued';
      else job.status = 'reconciliation_required';
    } else if (job.status === 'running') {
      job.status = job.type === 'command' ? 'reconciliation_required' : 'queued';
    }
    jobs[id] = job;
  }
  const queue = [...new Set(snapshot.queue.filter((id) => jobs[id]?.status === 'queued'))];
  for (const [id, job] of Object.entries(jobs)) if (job.status === 'queued' && !queue.includes(id)) queue.push(id);
  return { version: 1, jobs, queue };
}

export async function loadSnapshot(file: string): Promise<DurableSnapshot> {
  const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown;
  if (!validateSnapshot(parsed)) throw new Error('Runner journal failed structural validation');
  return recoverSnapshot(parsed);
}

/** Atomic replace with a durable temporary file. A failed write never replaces the previous journal. */
export async function saveSnapshot(file: string, snapshot: DurableSnapshot) {
  if (!validateSnapshot(snapshot)) throw new Error('Refusing to persist invalid runner journal');
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify({ ...snapshot, version: 1 }), { mode: 0o600, flag: 'wx' });
    const tempHandle = await open(temp, 'r');
    try { await tempHandle.sync(); } finally { await tempHandle.close(); }
    await rename(temp, file);
    const dirHandle = await open(path.dirname(file), 'r');
    try { await dirHandle.sync(); } finally { await dirHandle.close(); }
  } catch (e) {
    await unlink(temp).catch(() => undefined);
    throw e;
  }
}

export async function quarantineCorruptJournal(file: string) {
  const backup = `${file}.corrupt.${Date.now()}`;
  await copyFile(file, backup).catch(() => undefined);
  return backup;
}

export type PersistenceHealth = { status: 'healthy' | 'degraded'; pendingWrites: number; lastError?: string; degradedSince?: string };

/**
 * Serializes journal writes without permanently poisoning the queue after one failure.
 * A failed write is still rejected to its caller, but the next call starts after the
 * rejected promise and gets a fresh chance to persist.
 */
export function createPersistenceScheduler(save: () => Promise<void>) {
  let chain: Promise<void> = Promise.resolve();
  let pendingWrites = 0;
  let health: PersistenceHealth = { status: 'healthy', pendingWrites: 0 };
  const persist = () => {
    pendingWrites += 1;
    if (health.status !== 'degraded') health.degradedSince = new Date().toISOString();
    health = { ...health, status: 'degraded', pendingWrites, lastError: 'Journal write pending' };
    chain = chain.catch(() => undefined).then(async () => {
      try {
        await save();
        pendingWrites -= 1;
        health = pendingWrites === 0
          ? { status: 'healthy', pendingWrites: 0 }
          : { ...health, status: 'degraded', pendingWrites };
      } catch (e: any) {
        pendingWrites -= 1;
        health = { ...health, status: 'degraded', pendingWrites, lastError: String(e?.message ?? e).slice(0, 500) };
        throw e;
      }
    });
    return chain;
  };
  return { persist, flush: () => chain, getHealth: () => ({ ...health }) };
}
