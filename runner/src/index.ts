import { spawn } from 'child_process';
import express, { type Request, type Response } from 'express';
import { randomBytes } from 'crypto';
import { mkdir, readFile, realpath, rm, stat, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { safeRelPath, validPackage, verifySignature } from './sign';
import { createPersistenceScheduler, loadSnapshot, saveSnapshot, quarantineCorruptJournal, type DurableJob } from './persistence';

const env = (k: string, d?: string) => process.env[k] || d;
const need = (k: string) => { const v = env(k); if (!v) { console.error(`Missing env var ${k}`); process.exit(1); } return v; };

const SECRET = need('RUNNER_SECRET');
if (SECRET.length < 16) { console.error('RUNNER_SECRET must be at least 16 characters'); process.exit(1); }
const FRONTEND_ORIGIN = need('FRONTEND_ORIGIN');
const HOST_SUFFIX = need('PREVIEW_HOST_SUFFIX').toLowerCase();
const SCHEME = env('PREVIEW_SCHEME', 'https')!;
const IMAGE = env('SANDBOX_IMAGE', 'ascent-sandbox:latest')!;
const RUNTIME = env('DOCKER_RUNTIME');
const PORT = Number(env('PORT', '9000'));
const MAX_JOBS = Number(env('MAX_CONCURRENT_JOBS', '2'));
const TIMEOUT_MS = Number(env('JOB_TIMEOUT_SECONDS', '180')) * 1000;
const TTL_MS = Number(env('JOB_TTL_MINUTES', '60')) * 60_000;
const WORK = env('WORK_DIR', path.join(os.tmpdir(), 'ascent-runner'))!;
const STATE_FILE = env('STATE_FILE', path.join(WORK, 'jobs.json'))!;
const PERSISTENCE_ROOT = env('PERSISTENCE_ROOT');
const MAX_FILES = 3000;

type Status = 'queued' | 'installing' | 'building' | 'running' | 'ready' | 'done' | 'failed' | 'reconciliation_required';
interface Job {
  id: string; projectId: string; type: 'build' | 'command' | 'install'; status: Status; logs: string[];
  error?: string; previewDir?: string; changedFiles?: Record<string, string>; createdAt: number; dir: string;
  command?: string; pkg?: string; executionKey?: string;
}
const jobs = new Map<string, Job>();
const queue: Job[] = [];
const executionReservations = new Map<string, Promise<Job>>();
let active = 0;
const persistence = createPersistenceScheduler(() => {
  const snapshot = { version: 1 as const, jobs: Object.fromEntries(jobs) as Record<string, DurableJob>, queue: queue.map((j) => j.id) };
  return saveSnapshot(STATE_FILE, snapshot);
});
const persist = persistence.persist;
const persistBestEffort = () => { void persist().catch((e) => console.error('runner state persistence failed', e)); };

const log = (j: Job, line: string) => {
  for (const l of line.split('\n')) if (l.trim()) j.logs.push(l.slice(0, 500));
  if (j.logs.length > 500) j.logs.splice(0, j.logs.length - 500);
  persistBestEffort();
};

/** One container per step: no network unless asked, no capabilities, read-only root, resource-limited. */
function dockerRun(j: Job, step: string, opts: { network: boolean }, cmd: string[]): Promise<number> {
  const name = `ascent-${j.id}-${step}`;
  const args = [
    'run', '--rm', '--name', name,
    '--network', opts.network ? 'bridge' : 'none',
    '--memory', '1g', '--memory-swap', '1g', '--cpus', '1', '--pids-limit', '256',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--user', '1000:1000', '--read-only', '--tmpfs', '/tmp:rw,size=256m',
    '--ulimit', 'fsize=209715200',
    '-v', `${j.dir}:/work:rw`, '-w', '/work',
    '-e', 'HOME=/tmp', '-e', 'npm_config_cache=/tmp/.npm', '-e', 'CI=1',
    ...(RUNTIME ? ['--runtime', RUNTIME] : []),
    IMAGE, ...cmd,
  ];
  return new Promise((resolve) => {
    const p = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      log(j, `Timed out after ${TIMEOUT_MS / 1000}s`);
      spawn('docker', ['kill', name]).on('error', () => {});
    }, TIMEOUT_MS);
    p.stdout.on('data', (d) => log(j, String(d)));
    p.stderr.on('data', (d) => log(j, String(d)));
    p.on('error', (e) => { clearTimeout(timer); log(j, `Could not start docker: ${e.message}`); resolve(127); });
    p.on('close', (code) => { clearTimeout(timer); resolve(code ?? 1); });
  });
}

const exists = (p: string) => stat(p).then(() => true, () => false);
const chmodAll = (dir: string) => new Promise<void>((resolve, reject) => {
  const p = spawn('chmod', ['-R', 'a+rwX', dir]);
  p.on('close', (code) => code === 0 ? resolve() : reject(new Error(`Could not prepare job directory (chmod exited ${code ?? 1})`)));
  p.on('error', reject);
});

async function runJob(j: Job) {
  try {
    if (j.type === 'build') {
      if (await exists(path.join(j.dir, 'package.json'))) {
        j.status = 'installing';
        await persist();
        // Network is needed only here, and install scripts are disabled.
        let code = await dockerRun(j, 'install', { network: true }, ['npm', 'install', '--ignore-scripts', '--no-audit', '--no-fund']);
        if (code) throw new Error('Dependency install failed');
        j.status = 'building';
        await persist();
        await chmodAll(j.dir);
        code = await dockerRun(j, 'build', { network: false }, ['npm', 'run', 'build']);
        if (code) throw new Error('Build failed');
        for (const d of ['dist', 'build', 'out']) {
          if (await exists(path.join(j.dir, d, 'index.html'))) { j.previewDir = path.join(j.dir, d); break; }
        }
        if (!j.previewDir) throw new Error('Build finished but no dist/build/out folder with index.html was found');
      } else if (await exists(path.join(j.dir, 'index.html'))) {
        j.previewDir = j.dir; // plain static project
        log(j, 'No package.json: serving files as a static site');
      } else {
        throw new Error('Project has neither package.json nor index.html');
      }
      j.status = 'ready';
      await persist();
    } else if (j.type === 'install') {
      j.status = 'installing';
      await persist();
      const before = await readFile(path.join(j.dir, 'package.json'), 'utf8').catch(() => null);
      if (before === null) throw new Error('Project has no package.json');
      const code = await dockerRun(j, 'install', { network: true }, ['npm', 'install', '--ignore-scripts', '--no-audit', '--no-fund', j.pkg!]);
      if (code) throw new Error('npm install failed');
      j.changedFiles = {};
      for (const f of ['package.json', 'package-lock.json']) {
        const after = await readFile(path.join(j.dir, f), 'utf8').catch(() => null);
        if (after !== null && (f !== 'package.json' || after !== before)) j.changedFiles[f] = after;
      }
      j.status = 'done';
      await persist();
    } else {
      j.status = 'running';
      await persist();
      const code = await dockerRun(j, 'cmd', { network: false }, ['sh', '-c', j.command!]); // runs INSIDE the container
      if (code) throw new Error(`Command exited with code ${code}`);
      j.status = 'done';
      await persist();
    }
  } catch (e: any) {
    j.status = persistence.getHealth().status === 'degraded' ? 'reconciliation_required' : 'failed';
    j.error = e?.message ?? 'Job failed';
    persistBestEffort();
  } finally {
    active--;
    persistBestEffort();
    pump();
  }
}

function pump() {
  while (active < MAX_JOBS && queue.length) { active++; void runJob(queue.shift()!); }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  // Keep the original promise rejectable for waiting duplicate requests, while
  // preventing a zero-waiter rejection from becoming an unhandled rejection.
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}

/* ---------- API (signed requests from the Ascent backend only) ---------- */
const api = express();
api.use(express.json({ limit: '60mb', verify: (req: any, _res, buf) => { req.rawBody = buf.toString('utf8'); } }));
api.use((req: Request, res: Response, next) => {
  const raw = (req as any).rawBody ?? '';
  if (!verifySignature(SECRET, req.header('x-ascent-timestamp'), req.header('x-ascent-signature'), raw)) {
    return res.status(401).json({ error: 'Bad signature' });
  }
  next();
});

api.post('/jobs', async (req, res) => {
  const b = req.body ?? {};
  if (!['build', 'command', 'install'].includes(b.type) || typeof b.projectId !== 'string' || !b.files || typeof b.files !== 'object') {
    return res.status(400).json({ error: 'Invalid job' });
  }
  const entries = Object.entries(b.files as Record<string, unknown>);
  if (entries.length > MAX_FILES) return res.status(413).json({ error: 'Too many files' });
  if (b.type === 'install' && !(typeof b.package === 'string' && validPackage(b.package))) return res.status(400).json({ error: 'Invalid package name' });
  if (b.type === 'command' && !(typeof b.command === 'string' && b.command.length <= 500)) return res.status(400).json({ error: 'Invalid command' });
  const executionKey = typeof b.executionKey === 'string' && /^[a-zA-Z0-9._:-]{1,160}$/.test(b.executionKey) ? b.executionKey : undefined;
  const reservationKey = executionKey ? `${b.projectId}:${executionKey}` : undefined;
  if (reservationKey) {
    const existing = [...jobs.values()].find((j) => j.executionKey === executionKey && j.projectId === b.projectId);
    if (existing) return res.status(200).json({ jobId: existing.id, status: existing.status, existing: true });
    const pending = executionReservations.get(reservationKey);
    if (pending) {
      try { const j = await pending; return res.status(200).json({ jobId: j.id, status: j.status, existing: true }); }
      catch { return res.status(503).json({ error: 'Runner could not reserve execution identity' }); }
    }
  }
  if (queue.length >= 20) return res.status(429).json({ error: 'Runner busy' });

  const id = randomBytes(16).toString('hex'); // unguessable; also the preview subdomain
  const reservation = reservationKey ? deferred<Job>() : undefined;
  if (reservationKey && reservation) executionReservations.set(reservationKey, reservation.promise);
  const dir = path.join(WORK, id);
  try {
    await mkdir(dir, { recursive: true });
    for (const [rel, content] of entries) {
      const safe = safeRelPath(rel);
      if (!safe || typeof content !== 'string') throw Object.assign(new Error(`Invalid file: ${rel}`), { statusCode: 400 });
      const full = path.join(dir, safe);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content);
    }
    await chmodAll(dir);
  } catch (e: any) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    reservation?.reject(e);
    if (reservationKey) executionReservations.delete(reservationKey);
    const status = e?.statusCode === 400 ? 400 : 503;
    return res.status(status).json({ error: e?.statusCode === 400 ? e.message : 'Runner could not prepare job files' });
  }
  const job: Job = { id, projectId: b.projectId, type: b.type, status: 'queued', logs: [], createdAt: Date.now(), dir, command: b.command, pkg: b.package, executionKey };
  jobs.set(id, job);
  queue.push(job);
  try { await persist(); } catch (e: any) {
    jobs.delete(id);
    const i = queue.indexOf(job); if (i >= 0) queue.splice(i, 1);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    reservation?.reject(e);
    if (reservationKey) executionReservations.delete(reservationKey);
    return res.status(503).json({ error: 'Runner state could not be durably persisted' });
  }
  reservation?.resolve(job);
  if (reservationKey) executionReservations.delete(reservationKey);
  pump();
  res.status(202).json({ jobId: id, status: job.status });
});

api.get('/jobs/:id', (req, res) => {
  const j = jobs.get(req.params.id);
  if (!j || j.projectId !== req.query.projectId) return res.status(404).json({ error: 'Job not found' });
  res.json({
    jobId: j.id, status: j.status, logs: j.logs.slice(-200), error: j.error, changedFiles: j.changedFiles,
    previewUrl: j.status === 'ready' ? `${SCHEME}://${j.id}.${HOST_SUFFIX}/` : undefined,
  });
});

/* ---------- Preview hosting: one origin per job (<jobId>.<suffix>), static files only ---------- */
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.wasm': 'application/wasm', '.map': 'application/json',
};
// Reports runtime errors and console output to the Ascent frontend that embeds the preview.
const REPORTER = `<script>(function(){var T=${JSON.stringify(FRONTEND_ORIGIN)};function s(m){try{parent.postMessage(Object.assign({source:'ascent-preview'},m),T)}catch(e){}}
addEventListener('error',function(e){s({type:'runtime-error',message:String(e.message),file:e.filename,line:e.lineno})});
addEventListener('unhandledrejection',function(e){s({type:'runtime-error',message:String(e.reason)})});
['error','warn'].forEach(function(k){var o=console[k];console[k]=function(){s({type:'console',level:k,text:[].slice.call(arguments).map(String).join(' ').slice(0,500)});o.apply(console,arguments)}});
s({type:'loaded'})})();</script>`;

async function servePreview(req: Request, res: Response, id: string) {
  const j = jobs.get(id);
  if (!j || j.status !== 'ready' || !j.previewDir) return res.status(404).send('Preview not found or expired');
  const base = path.resolve(j.previewDir);
  let rel = decodeURIComponent(req.path);
  let full = path.resolve(base, '.' + rel);
  if (full !== base && !full.startsWith(base + path.sep)) return res.status(403).send('Forbidden');
  if (await stat(full).then((s) => s.isDirectory(), () => false)) full = path.join(full, 'index.html');
  if (!(await exists(full))) {
    if (path.extname(rel)) return res.status(404).send('Not found');
    full = path.join(base, 'index.html'); // SPA fallback
  }
  // Never serve anything that resolves (via symlinks created by a build) outside the preview folder.
  const real = await realpath(full).catch(() => '');
  const realBase = await realpath(base);
  if (!real || !real.startsWith(realBase + path.sep)) return res.status(403).send('Forbidden');
  res.set({
    'Content-Security-Policy': `frame-ancestors ${FRONTEND_ORIGIN}`,
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
  });
  const ext = path.extname(full).toLowerCase();
  res.type(MIME[ext] ?? 'application/octet-stream');
  if (ext === '.html') {
    const html = (await readFile(full, 'utf8')).replace(/<head[^>]*>/i, (m) => m + REPORTER);
    return res.send(html.includes(REPORTER) ? html : REPORTER + html);
  }
  res.send(await readFile(full));
}

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  const host = (req.headers.host ?? '').toLowerCase();
  if (host.endsWith('.' + HOST_SUFFIX)) {
    const id = host.slice(0, -(HOST_SUFFIX.length + 1));
    if (!/^[0-9a-f]{32}$/.test(id)) return res.status(404).end();
    return void servePreview(req, res, id).catch(() => res.status(500).send('Error'));
  }
  next();
});
app.get('/health', (_req, res) => {
  const persistenceHealth = persistence.getHealth();
  const degraded = persistenceHealth.status === 'degraded';
  res.status(degraded ? 503 : 200).json({ ok: !degraded, active, queued: queue.length, persistence: persistenceHealth });
});
app.use(api);

// Expire jobs and delete their files.
setInterval(() => {
  for (const [id, j] of jobs) {
    if (Date.now() - j.createdAt > TTL_MS && !['queued', 'installing', 'building', 'running'].includes(j.status)) {
      jobs.delete(id);
      void rm(j.dir, { recursive: true, force: true });
      persistBestEffort();
    }
  }
}, 60_000).unref();

const shutdown = async (signal: string) => {
  console.log(`Received ${signal}; flushing runner journal before shutdown`);
  try { await persistence.flush(); } catch (e: any) { console.error(`Runner journal flush failed: ${e?.message ?? e}`); }
  process.exit(0);
};
process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
process.once('SIGINT', () => { void shutdown('SIGINT'); });

async function start() {
  await mkdir(WORK, { recursive: true });
  const workReal = await realpath(WORK);
  const stateParent = await realpath(path.dirname(STATE_FILE)).catch(() => '');
  if (!stateParent || !workReal) throw new Error('Persistent WORK_DIR/STATE_FILE storage is unavailable');
  if (PERSISTENCE_ROOT) {
    const root = await realpath(PERSISTENCE_ROOT);
    if (!(workReal === root || workReal.startsWith(root + path.sep)) || !(stateParent === root || stateParent.startsWith(root + path.sep))) throw new Error('WORK_DIR and STATE_FILE must be inside PERSISTENCE_ROOT');
  } else if (env('NODE_ENV') === 'production' && (workReal.startsWith('/tmp/') || stateParent.startsWith('/tmp/'))) {
    throw new Error('Production runner requires persistent WORK_DIR/STATE_FILE; configure PERSISTENCE_ROOT');
  }
  let restored;
  try { restored = await loadSnapshot(STATE_FILE); }
  catch (e: any) {
    const backup = await quarantineCorruptJournal(STATE_FILE);
    console.error(`Runner journal invalid; quarantined at ${backup}: ${e?.message ?? e}`);
    restored = { version: 1 as const, jobs: {}, queue: [] };
  }
  for (const job of Object.values(restored.jobs)) jobs.set(job.id, job as Job);
  for (const id of restored.queue) { const job = jobs.get(id); if (job) queue.push(job); }
  await persist();
  pump();
  app.listen(PORT, () => console.log(`Ascent runner on :${PORT}`));
}
void start();
