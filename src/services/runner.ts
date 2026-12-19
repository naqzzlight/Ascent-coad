import { createHmac } from 'crypto';
import { config } from '../config';
import { HttpError } from '../lib/errors';

export const runnerConfigured = () => Boolean(config.PREVIEW_RUNNER_URL && config.PREVIEW_RUNNER_SECRET);

/**
 * Talks to the separate, isolated execution service (docs/RUNNER.md).
 * The API server NEVER runs project code itself.
 */
export async function runnerRequest<T = unknown>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  if (!runnerConfigured()) throw new HttpError(501, 'Execution runner is not configured', 'runner_not_configured');
  const payload = body === undefined ? '' : JSON.stringify(body);
  const ts = Date.now().toString();
  const sig = createHmac('sha256', config.PREVIEW_RUNNER_SECRET!).update(`${ts}.${payload}`).digest('hex');
  const res = await fetch(`${config.PREVIEW_RUNNER_URL}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-ascent-timestamp': ts, 'x-ascent-signature': sig },
    body: payload || undefined,
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new HttpError(502, `Runner responded with ${res.status}`);
  return (await res.json()) as T;
}
