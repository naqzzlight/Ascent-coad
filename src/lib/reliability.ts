export const DEFAULT_QUOTA = {
  storageBytes: 1_073_741_824,
  maxProjects: 50,
  maxFilesPerProject: 2000,
  maxConcurrentBuilds: 2,
} as const;

export const MAX_BUILD_ATTEMPTS = 3;

export function assertQuota(usedBytes: number, incomingBytes: number, limit: number = DEFAULT_QUOTA.storageBytes) {
  if (!Number.isSafeInteger(usedBytes) || !Number.isSafeInteger(incomingBytes) || incomingBytes < 0) {
    throw new Error('Invalid storage accounting value');
  }
  if (usedBytes + incomingBytes > limit) {
    const e = new Error('Storage quota exceeded');
    (e as any).code = 'storage_quota_exceeded';
    throw e;
  }
}

export function retryAllowed(attempt: number, maxAttempts = MAX_BUILD_ATTEMPTS) {
  return Number.isInteger(attempt) && attempt < maxAttempts;
}

export function redactError(message: unknown, max = 1000) {
  return String(message ?? 'Unknown error').replace(/[\r\n\t]+/g, ' ').slice(0, max);
}
