import type { NextFunction, Request, Response } from 'express';
import { supabaseAdmin } from '../lib/clients';
import { config } from '../config';
import { HttpError } from '../lib/errors';
import { hashToken } from '../lib/tokens';

export interface AuthedUser { id: string; email: string }
export interface ConnectorRow {
  id: string; owner_id: string; platform: 'chatgpt' | 'claude' | 'gemini' | 'manus';
  label: string; scopes: string[]; project_ids: string[];
}
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request { user?: AuthedUser; accessToken?: string; connector?: ConnectorRow }
  }
}

function bearer(req: Request): string {
  const h = req.headers.authorization;
  if (!h || !h.startsWith('Bearer ')) throw new HttpError(401, 'Missing bearer token');
  return h.slice(7).trim();
}

/** User session auth: validates the Supabase access token with Supabase itself. */
export async function requireUser(req: Request, _res: Response, next: NextFunction) {
  try {
    const token = bearer(req);
    const { data, error } = await supabaseAdmin.auth.getUser(token);
    if (error || !data.user) throw new HttpError(401, 'Invalid or expired session');
    req.user = { id: data.user.id, email: data.user.email ?? '' };
    req.accessToken = token;
    next();
  } catch (e) { next(e); }
}

/** Connector auth: opaque `asc_` token, looked up by SHA-256 hash, must not be revoked. */
export async function requireConnector(req: Request, res: Response, next: NextFunction) {
  try {
    const token = bearer(req);
    if (!token.startsWith('asc_')) throw new HttpError(401, 'Invalid connector token');
    const { data, error } = await supabaseAdmin
      .from('connectors')
      .select('id, owner_id, platform, label, scopes, project_ids, token_expires_at')
      .eq('token_hash', hashToken(token))
      .is('revoked_at', null)
      .maybeSingle();
    if (error) throw new HttpError(500, 'Connector lookup failed');
    if (!data) throw new HttpError(401, 'Invalid or revoked connector token');
    if (data.token_expires_at && new Date(data.token_expires_at) < new Date()) throw new HttpError(401, 'Access token expired');
    req.connector = data as ConnectorRow;
    await supabaseAdmin.from('connectors').update({ last_used_at: new Date().toISOString() }).eq('id', data.id);
    next();
  } catch (e) {
    if (e instanceof HttpError && e.status === 401) {
      res.set('WWW-Authenticate', `Bearer resource_metadata="${config.PUBLIC_API_URL}/.well-known/oauth-protected-resource"`);
    }
    next(e);
  }
}
