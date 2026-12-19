import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import { ZodError } from 'zod';
import { config } from './config';
import { HttpError } from './lib/errors';
import { approvalsRouter } from './routes/approvals';
import { authRouter } from './routes/auth';
import { connectorsRouter } from './routes/connectors';
import { dashboardRouter } from './routes/dashboard';
import { mcpRouter } from './routes/mcp';
import { oauthRouter, wellKnownRouter } from './routes/oauth';
import { projectsRouter } from './routes/projects';
import { v1Router } from './routes/v1';
import { checkDependencies } from './services/health';
import { recoverApprovedApprovals } from './services/approvals';

export const app = express();
app.set('trust proxy', 1); // Render sits behind a proxy
app.disable('x-powered-by');
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));

// Browser API: only the configured frontend origin. The MCP endpoint is called server-to-server by AI platforms.
const browserCors = cors({ origin: config.FRONTEND_ORIGIN, credentials: false, maxAge: 600 });
const openCors = cors({ origin: '*', maxAge: 600 });
app.use((req, res, next) => {
  const p = req.path;
  if (p.startsWith('/mcp') || p.startsWith('/api/v1/mcp') || p === '/oauth/authorize') return next(); // server-to-server / browser redirect
  if (p.startsWith('/.well-known') || p === '/oauth/token' || p === '/oauth/register') return openCors(req, res, next);
  return browserCors(req, res, next);
});

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false, limit: '10kb' }));
app.use(rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: true, legacyHeaders: false }));

app.use((_req, res, next) => { res.set('API-Version', '1'); next(); });
app.get('/health', (_req, res) => res.json({ ok: true, version: '1', service: 'ascent-backend' }));
app.get('/health/dependencies', async (req, res, next) => { try { res.json(await checkDependencies()); } catch (e) { next(e); } });

app.use('/auth', rateLimit({ windowMs: 15 * 60_000, limit: 30, standardHeaders: true, legacyHeaders: false }), authRouter);
app.use('/dashboard', dashboardRouter);
app.use('/projects', projectsRouter);
app.use('/connectors', connectorsRouter);
app.use('/approvals', approvalsRouter);
app.use('/.well-known', wellKnownRouter);
app.use('/oauth', rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false }), oauthRouter);
app.use('/mcp', rateLimit({ windowMs: 60_000, limit: 120 }), mcpRouter);
// Versioned aliases are additive; the original paths remain backward compatible.
app.use('/api/v1', v1Router);

app.use((_req, res) => res.status(404).json({ error: 'Not found' }));

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof ZodError) {
    return res.status(400).json({ error: 'Invalid request', details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
  }
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, code: err.code });
  if ((err as any)?.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large' });
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
});

if (require.main === module) {
  const recovery = setInterval(() => { void recoverApprovedApprovals().catch((e) => console.error('approval recovery failed', e)); }, 30_000);
  recovery.unref();
  void recoverApprovedApprovals().catch((e) => console.error('initial approval recovery failed', e));
  app.listen(config.PORT, () => console.log(`Ascent backend listening on :${config.PORT}`));
}
