import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config';
import { supabaseAdmin } from '../lib/clients';
import { HttpError, asyncHandler } from '../lib/errors';
import { generateConnectorToken } from '../lib/tokens';
import { requireUser } from '../middleware/auth';
import { logActivity } from '../services/activity';
import { getOwnedProject } from '../services/projects';
import { getConnectorHealth } from '../services/health';

export const connectorsRouter = Router();
connectorsRouter.use(requireUser);

import { PLATFORMS, SCOPES } from './oauth';

/**
 * Honest availability. Nothing is marked "verified" until it has been tested end-to-end
 * against the real platform. Update this list only after such a test.
 */
connectorsRouter.get('/platforms', (_req, res) => {
  res.json(PLATFORMS.map((id) => ({
    id, status: 'implemented_untested',
    method: 'Remote MCP server with bearer token',
    note: 'Server speaks MCP over HTTP. Not yet verified against this platform; platforms that require OAuth for remote connectors will not accept a bearer token (OAuth is not implemented yet).',
  })));
});

const COLS = 'id, platform, label, token_prefix, scopes, project_ids, auth_method, token_expires_at, created_at, last_used_at, revoked_at';

connectorsRouter.get('/', asyncHandler(async (req, res) => {
  const { data, error } = await supabaseAdmin.from('connectors').select(COLS)
    .eq('owner_id', req.user!.id).order('created_at', { ascending: false });
  if (error) throw new HttpError(500, 'Could not list connectors');
  const now = Date.now();
  res.json((data ?? []).map((c: any) => ({
    ...c,
    status: c.revoked_at ? 'revoked' : 'active', // OAuth access tokens refresh themselves; expiry alone is not a disconnect
    access_token_expired: c.token_expires_at ? new Date(c.token_expires_at).getTime() < now : false,
  })));
}));

const createSchema = z.object({
  platform: z.enum(PLATFORMS),
  label: z.string().trim().max(60).default(''),
  scopes: z.array(z.enum(SCOPES)).min(1).default(['files:read', 'files:write']),
  projectIds: z.array(z.string().uuid()).min(1).max(50),
});

connectorsRouter.post('/', asyncHandler(async (req, res) => {
  const b = createSchema.parse(req.body);
  for (const id of b.projectIds) await getOwnedProject(req.user!.id, id);
  const { token, hash, prefix } = generateConnectorToken();
  const { data, error } = await supabaseAdmin.from('connectors').insert({
    owner_id: req.user!.id, platform: b.platform, label: b.label, token_hash: hash, token_prefix: prefix,
    scopes: [...new Set(b.scopes)], project_ids: b.projectIds,
  }).select(COLS).single();
  if (error) throw new HttpError(500, 'Could not create connector');
  await logActivity(req.user!.id, null, { type: 'user', label: 'You' }, 'connector.created', { platform: b.platform, id: data.id });
  // The token is shown exactly once; only its hash is stored.
  res.status(201).json({ connector: data, token, mcpUrl: `${config.PUBLIC_API_URL}/mcp` });
}));

connectorsRouter.patch('/:id', asyncHandler(async (req, res) => {
  const b = z.object({
    label: z.string().trim().max(60).optional(),
    scopes: z.array(z.enum(SCOPES)).min(1).optional(),
    projectIds: z.array(z.string().uuid()).min(1).max(50).optional(),
  }).parse(req.body);
  if (b.projectIds) for (const id of b.projectIds) await getOwnedProject(req.user!.id, id);
  const patch: Record<string, unknown> = {};
  if (b.label !== undefined) patch.label = b.label;
  if (b.scopes) patch.scopes = [...new Set(b.scopes)];
  if (b.projectIds) patch.project_ids = b.projectIds;
  const { data, error } = await supabaseAdmin.from('connectors').update(patch)
    .eq('id', req.params.id).eq('owner_id', req.user!.id).is('revoked_at', null).select(COLS).maybeSingle();
  if (error) throw new HttpError(500, 'Could not update connector');
  if (!data) throw new HttpError(404, 'Connector not found');
  res.json(data);
}));

connectorsRouter.post('/:id/rotate', asyncHandler(async (req, res) => {
  const { token, hash, prefix } = generateConnectorToken();
  const { data, error } = await supabaseAdmin.from('connectors').update({ token_hash: hash, token_prefix: prefix })
    .eq('id', req.params.id).eq('owner_id', req.user!.id).is('revoked_at', null).select(COLS).maybeSingle();
  if (error) throw new HttpError(500, 'Could not rotate token');
  if (!data) throw new HttpError(404, 'Connector not found');
  await logActivity(req.user!.id, null, { type: 'user', label: 'You' }, 'connector.rotated', { id: data.id });
  res.json({ connector: data, token, mcpUrl: `${config.PUBLIC_API_URL}/mcp` });
}));

connectorsRouter.delete('/:id', asyncHandler(async (req, res) => {
  const { data, error } = await supabaseAdmin.from('connectors').update({ revoked_at: new Date().toISOString() })
    .eq('id', req.params.id).eq('owner_id', req.user!.id).is('revoked_at', null).select('id, platform').maybeSingle();
  if (error) throw new HttpError(500, 'Could not revoke connector');
  if (!data) throw new HttpError(404, 'Connector not found');
  await logActivity(req.user!.id, null, { type: 'user', label: 'You' }, 'connector.revoked', { id: data.id, platform: data.platform });
  res.status(204).end();
}));

connectorsRouter.get('/:id/activity', asyncHandler(async (req, res) => {
  const { data, error } = await supabaseAdmin.from('activity')
    .select('id, project_id, action, detail, created_at')
    .eq('owner_id', req.user!.id).eq('connector_id', req.params.id).order('created_at', { ascending: false }).limit(100);
  if (error) throw new HttpError(500, 'Could not read activity');
  res.json(data);
}));

connectorsRouter.get('/:id/health', asyncHandler(async (req, res) => {
  const health = await getConnectorHealth(req.user!.id, req.params.id);
  if (!health) throw new HttpError(404, 'Connector not found');
  res.json(health);
}));
