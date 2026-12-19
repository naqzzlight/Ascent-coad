import { createHash, randomBytes } from 'crypto';
import { Router, type Response } from 'express';
import { z } from 'zod';
import { config } from '../config';
import { supabaseAdmin } from '../lib/clients';
import { HttpError, asyncHandler } from '../lib/errors';
import { verifyPkceS256 } from '../lib/pkce';
import { generateConnectorToken, hashToken } from '../lib/tokens';
import { requireUser } from '../middleware/auth';
import { logActivity } from '../services/activity';
import { getOwnedProject } from '../services/projects';

/**
 * OAuth 2.1 authorization server for MCP clients (authorization code + PKCE S256, public clients,
 * dynamic client registration, rotating refresh tokens). Access tokens are the same opaque `asc_`
 * tokens used by manual connectors, so revoking a connector kills OAuth access immediately.
 *
 * The consent screen itself is a frontend page: /authorize redirects there, and the frontend
 * calls GET /oauth/requests/:id and POST /oauth/requests/:id/decision with the user's session.
 */
export const SCOPES = ['files:read', 'files:write', 'files:delete', 'commands:run', 'preview:build'] as const;
export const PLATFORMS = ['chatgpt', 'claude', 'gemini', 'manus'] as const;

const ACCESS_TTL_S = 3600;
const REFRESH_TTL_S = 30 * 24 * 3600;
const rand = (n = 32) => randomBytes(n).toString('base64url');
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const iso = (secondsFromNow: number) => new Date(Date.now() + secondsFromNow * 1000).toISOString();

export const wellKnownRouter = Router();
wellKnownRouter.get(['/oauth-protected-resource', '/oauth-protected-resource/mcp'], (_req, res) => {
  res.json({
    resource: `${config.PUBLIC_API_URL}/mcp`,
    authorization_servers: [config.PUBLIC_API_URL],
    bearer_methods_supported: ['header'],
    scopes_supported: SCOPES,
  });
});
wellKnownRouter.get(['/oauth-authorization-server', '/oauth-authorization-server/mcp'], (_req, res) => {
  res.json({
    issuer: config.PUBLIC_API_URL,
    authorization_endpoint: `${config.PUBLIC_API_URL}/oauth/authorize`,
    token_endpoint: `${config.PUBLIC_API_URL}/oauth/token`,
    registration_endpoint: `${config.PUBLIC_API_URL}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: SCOPES,
  });
});

export const oauthRouter = Router();

const oauthError = (res: Response, status: number, error: string, description?: string) =>
  res.status(status).set('Cache-Control', 'no-store').json({ error, error_description: description });

function validRedirect(u: string): boolean {
  try {
    const url = new URL(u);
    if (url.hash) return false;
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    return url.protocol === 'https:' || (url.protocol === 'http:' && local);
  } catch { return false; }
}

// RFC 7591 dynamic client registration (public clients only).
oauthRouter.post('/register', asyncHandler(async (req, res) => {
  const b = z.object({
    client_name: z.string().trim().min(1).max(80).default('MCP client'),
    redirect_uris: z.array(z.string().max(500)).min(1).max(5),
  }).passthrough().safeParse(req.body);
  if (!b.success || !b.data.redirect_uris.every(validRedirect)) {
    return oauthError(res, 400, 'invalid_redirect_uri', 'redirect_uris must be https (or http://localhost) URLs without fragments');
  }
  const clientId = `ascc_${rand(18)}`;
  const { error } = await supabaseAdmin.from('oauth_clients').insert({
    client_id: clientId, client_name: b.data.client_name, redirect_uris: b.data.redirect_uris,
  });
  if (error) throw new HttpError(500, 'Registration failed');
  res.status(201).set('Cache-Control', 'no-store').json({
    client_id: clientId, client_name: b.data.client_name, redirect_uris: b.data.redirect_uris,
    token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
  });
}));

// Browser redirect from the AI platform. Validates, stores the request, hands off to the frontend consent page.
oauthRouter.get('/authorize', asyncHandler(async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const { data: client } = await supabaseAdmin.from('oauth_clients').select('*').eq('client_id', q.client_id ?? '').maybeSingle();
  if (!client || !q.redirect_uri || !client.redirect_uris.includes(q.redirect_uri)) {
    return res.status(400).json({ error: 'invalid_request', error_description: 'Unknown client or redirect_uri' }); // never redirect on these
  }
  const back = (error: string) => {
    const u = new URL(q.redirect_uri!);
    u.searchParams.set('error', error);
    if (q.state) u.searchParams.set('state', q.state);
    return res.redirect(302, u.toString());
  };
  if (q.response_type !== 'code') return back('unsupported_response_type');
  if (!q.code_challenge || q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9\-_]{43}$/.test(q.code_challenge)) return back('invalid_request');
  const { data, error } = await supabaseAdmin.from('oauth_requests').insert({
    client_id: client.client_id, redirect_uri: q.redirect_uri, code_challenge: q.code_challenge,
    state: q.state ?? null, scope: (q.scope ?? '').slice(0, 300), expires_at: iso(600),
  }).select('id').single();
  if (error) return back('server_error');
  res.redirect(302, `${config.FRONTEND_ORIGIN}/oauth/consent?request_id=${data.id}`);
}));

async function loadRequest(id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new HttpError(404, 'Request not found');
  const { data } = await supabaseAdmin.from('oauth_requests').select('*, oauth_clients(client_name)').eq('id', id).maybeSingle();
  if (!data || data.decided_at || new Date(data.expires_at) < new Date()) throw new HttpError(404, 'Request not found or expired');
  return data as any;
}

// Frontend consent page (user session required).
oauthRouter.get('/requests/:id', requireUser, asyncHandler(async (req, res) => {
  const r = await loadRequest(req.params.id);
  const requested = r.scope.split(/[ ,]+/).filter((s: string) => (SCOPES as readonly string[]).includes(s));
  res.json({
    id: r.id, clientName: r.oauth_clients.client_name, redirectHost: new URL(r.redirect_uri).host,
    requestedScopes: requested, availableScopes: SCOPES, platforms: PLATFORMS, expiresAt: r.expires_at,
  });
}));

oauthRouter.post('/requests/:id/decision', requireUser, asyncHandler(async (req, res) => {
  const b = z.object({
    approve: z.boolean(),
    platform: z.enum(PLATFORMS).optional(),
    scopes: z.array(z.enum(SCOPES)).min(1).optional(),
    projectIds: z.array(z.string().uuid()).min(1).max(50).optional(),
  }).parse(req.body);
  const r = await loadRequest(req.params.id);
  const target = new URL(r.redirect_uri);
  if (r.state) target.searchParams.set('state', r.state);

  if (!b.approve) {
    await supabaseAdmin.from('oauth_requests').update({ decided_at: new Date().toISOString(), owner_id: req.user!.id })
      .eq('id', r.id).is('decided_at', null);
    target.searchParams.set('error', 'access_denied');
    return res.json({ redirectUrl: target.toString() });
  }
  if (!b.platform || !b.scopes || !b.projectIds) throw new HttpError(400, 'platform, scopes and projectIds are required to approve');
  const requested = r.scope.split(/[ ,]+/).filter(Boolean);
  const scopes = requested.length ? b.scopes.filter((s) => requested.includes(s)) : b.scopes; // can only narrow, never widen
  if (!scopes.length) throw new HttpError(400, 'No granted scope matches the request');
  for (const id of b.projectIds) await getOwnedProject(req.user!.id, id);

  const code = rand(32);
  const { data: claimed } = await supabaseAdmin.from('oauth_requests').update({
    decided_at: new Date().toISOString(), owner_id: req.user!.id, code_hash: sha(code), code_expires_at: iso(60),
    chosen_scopes: scopes, chosen_project_ids: b.projectIds, platform: b.platform,
  }).eq('id', r.id).is('decided_at', null).select('id').maybeSingle();
  if (!claimed) throw new HttpError(409, 'Request already decided');
  target.searchParams.set('code', code);
  res.json({ redirectUrl: target.toString() });
}));

// Token endpoint: JSON or form-encoded body.
oauthRouter.post('/token', asyncHandler(async (req, res) => {
  const b = (req.body ?? {}) as Record<string, string | undefined>;
  const issue = async (connectorId: string | null, base: Record<string, unknown>) => {
    const access = generateConnectorToken();
    const refresh = `ascr_${rand(32)}`;
    const patch = {
      token_hash: access.hash, token_prefix: access.prefix, token_expires_at: iso(ACCESS_TTL_S),
      refresh_hash: sha(refresh), refresh_expires_at: iso(REFRESH_TTL_S),
    };
    let scopes: string[];
    if (connectorId) {
      const { data } = await supabaseAdmin.from('connectors').update(patch).eq('id', connectorId).select('scopes').single();
      scopes = data?.scopes ?? [];
    } else {
      const { data, error } = await supabaseAdmin.from('connectors').insert({ ...base, ...patch }).select('id, scopes, owner_id, platform').single();
      if (error || !data) throw new HttpError(500, 'Could not issue token');
      scopes = data.scopes;
      await logActivity(data.owner_id, null, { type: 'user', label: 'You' }, 'connector.created', { platform: data.platform, id: data.id, via: 'oauth' });
    }
    res.set('Cache-Control', 'no-store').json({
      access_token: access.token, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: scopes.join(' '),
    });
  };

  if (b.grant_type === 'authorization_code') {
    if (!b.code || !b.client_id || !b.redirect_uri || !b.code_verifier) return oauthError(res, 400, 'invalid_request', 'Missing parameter');
    // Single-use: flip code_used atomically; a replayed code gets nothing.
    const { data: r } = await supabaseAdmin.from('oauth_requests').update({ code_used: true })
      .eq('code_hash', sha(b.code)).eq('code_used', false).gt('code_expires_at', new Date().toISOString())
      .select('*, oauth_clients(client_name)').maybeSingle();
    if (!r || r.client_id !== b.client_id || r.redirect_uri !== b.redirect_uri || !verifyPkceS256(b.code_verifier, r.code_challenge)) {
      return oauthError(res, 400, 'invalid_grant', 'Code is invalid, expired or already used');
    }
    return issue(null, {
      owner_id: r.owner_id, platform: r.platform, label: (r as any).oauth_clients.client_name,
      scopes: r.chosen_scopes, project_ids: r.chosen_project_ids, auth_method: 'oauth', oauth_client_id: r.client_id,
    });
  }

  if (b.grant_type === 'refresh_token') {
    if (!b.refresh_token || !b.client_id) return oauthError(res, 400, 'invalid_request', 'Missing parameter');
    const { data: c } = await supabaseAdmin.from('connectors').select('id')
      .eq('refresh_hash', sha(b.refresh_token)).eq('oauth_client_id', b.client_id)
      .is('revoked_at', null).gt('refresh_expires_at', new Date().toISOString()).maybeSingle();
    if (!c) return oauthError(res, 400, 'invalid_grant', 'Refresh token is invalid or expired');
    return issue(c.id, {}); // rotates both tokens; the old refresh token stops working
  }
  return oauthError(res, 400, 'unsupported_grant_type');
}));

export { hashToken };
