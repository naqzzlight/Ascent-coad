import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: z.coerce.number().default(8080),
  FRONTEND_ORIGIN: z.string().min(1),
  PUBLIC_API_URL: z.string().min(1),
  SUPABASE_URL: z.string().url(),
  SUPABASE_ANON_KEY: z.string().min(1),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),
  BLOMP_S3_ENDPOINT: z.string().url(),
  BLOMP_S3_REGION: z.string().min(1),
  BLOMP_S3_BUCKET: z.string().min(1),
  BLOMP_S3_ACCESS_KEY_ID: z.string().min(1),
  BLOMP_S3_SECRET_ACCESS_KEY: z.string().min(1),
  PREVIEW_RUNNER_URL: z.string().url().optional(),
  PREVIEW_RUNNER_SECRET: z.string().min(16).optional(),
});

// Treat empty strings as "not set" so blank optional vars in Render don't fail validation.
const env = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== ''));
// Keep deployments that used the earlier Render variable name working without exposing or copying the secret.
if (!env.SUPABASE_SERVICE_ROLE_KEY && env.SUPABASE_SERVICE_ROLE) {
  env.SUPABASE_SERVICE_ROLE_KEY = env.SUPABASE_SERVICE_ROLE;
}
const parsed = schema.safeParse(env);
if (!parsed.success) {
  const missing = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n  ');
  console.error(`Invalid or missing environment variables:\n  ${missing}`);
  process.exit(1);
}
export const config = parsed.data;
