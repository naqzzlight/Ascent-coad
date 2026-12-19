import { HttpError } from './errors';

export const MAX_FILE_BYTES = 1_000_000;
export const MAX_PROJECT_FILES = 2000;

export function safePath(input: unknown): string {
  if (typeof input !== 'string') throw new HttpError(400, 'path must be a string');
  const p = input.replace(/\\/g, '/');
  if (!p || p.length > 300 || p.includes('\0') || p.startsWith('/')) {
    throw new HttpError(400, 'Invalid file path');
  }
  const parts = p.split('/');
  if (parts.some((s) => s === '' || s === '.' || s === '..')) {
    throw new HttpError(400, 'Invalid file path');
  }
  return parts.join('/');
}

export function checkContent(content: unknown): string {
  if (typeof content !== 'string') throw new HttpError(400, 'content must be a string');
  if (content.includes('\0')) throw new HttpError(400, 'Binary content is not supported');
  if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) {
    throw new HttpError(413, `File exceeds ${MAX_FILE_BYTES} bytes`);
  }
  return content;
}
