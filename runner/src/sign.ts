import { createHmac, timingSafeEqual } from 'crypto';

export const sign = (secret: string, ts: string, body: string) =>
  createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');

export function verifySignature(secret: string, ts: string | undefined, sig: string | undefined, body: string, now = Date.now()): boolean {
  if (!ts || !sig || !/^\d{10,16}$/.test(ts) || Math.abs(now - Number(ts)) > 60_000) return false;
  const a = Buffer.from(sign(secret, ts, body));
  const b = Buffer.from(sig);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function safeRelPath(p: string): string | null {
  const n = p.replace(/\\/g, '/');
  if (!n || n.length > 300 || n.includes('\0') || n.startsWith('/')) return null;
  const parts = n.split('/');
  return parts.some((s) => s === '' || s === '.' || s === '..') ? null : parts.join('/');
}

export const validPackage = (p: string) =>
  p.length <= 214 && /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(@[A-Za-z0-9._^~<>=*-]+)?$/i.test(p);
