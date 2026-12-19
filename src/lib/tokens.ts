import { createHash, randomBytes } from 'crypto';

export function generateConnectorToken() {
  const token = `asc_${randomBytes(32).toString('base64url')}`;
  return { token, hash: hashToken(token), prefix: token.slice(0, 12) };
}
export const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');
