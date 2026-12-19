import { createClient } from '@supabase/supabase-js';
import { S3Client } from '@aws-sdk/client-s3';
import { config } from '../config';

const opts = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };

/** Service-role client: server-side data access only. Never leaves this process. */
export const supabaseAdmin = createClient(config.SUPABASE_URL, config.SUPABASE_SERVICE_ROLE_KEY, opts);
/** Anon client: used only to run Supabase Auth flows (signup, login, reset) on behalf of users. */
export const supabaseAuth = createClient(config.SUPABASE_URL, config.SUPABASE_ANON_KEY, opts);

export const s3 = new S3Client({
  endpoint: config.BLOMP_S3_ENDPOINT,
  region: config.BLOMP_S3_REGION,
  forcePathStyle: true,
  credentials: {
    accessKeyId: config.BLOMP_S3_ACCESS_KEY_ID,
    secretAccessKey: config.BLOMP_S3_SECRET_ACCESS_KEY,
  },
});
