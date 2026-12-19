import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../config';
import { supabaseAdmin, supabaseAuth } from '../lib/clients';
import { HttpError, asyncHandler } from '../lib/errors';
import { requireUser } from '../middleware/auth';
import { PASSWORD_MIN } from '../lib/validation';
import {
  changeEmailBody, emailSchema, forgotBody, parseReset, parseVerifyEmail, resendBody, signupBody, verifyEmailChangeBody,
} from '../lib/validation';

export const authRouter = Router();
const email = emailSchema;

/** Extra protection for endpoints that send email or consume OTPs: keyed by client IP + target email. */
const otpKey = (req: any) => `${req.ip}|${String(req.body?.email ?? req.body?.newEmail ?? '').toLowerCase().slice(0, 254)}`;
const sendLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 5, standardHeaders: true, legacyHeaders: false, keyGenerator: otpKey, message: { error: 'Too many requests. Please wait before trying again.' } });
const verifyLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 10, standardHeaders: true, legacyHeaders: false, keyGenerator: otpKey, message: { error: 'Too many attempts. Please wait before trying again.' } });

/** Map Supabase Auth errors to safe, useful responses. Never echoes secrets, OTPs or tokens. */
function authError(error: any, fallback: string): HttpError {
  const code = error?.code as string | undefined, status = Number(error?.status) || 0;
  if (code === 'over_email_send_rate_limit' || code === 'over_request_rate_limit' || status === 429) return new HttpError(429, 'Too many requests. Please wait a minute and try again.', 'rate_limited');
  if (code === 'otp_expired') return new HttpError(400, 'This code has expired. Request a new one.', 'otp_expired');
  if (code === 'weak_password') return new HttpError(400, `Password must be at least ${PASSWORD_MIN} characters`, 'weak_password');
  if (code === 'email_exists') return new HttpError(409, 'That email address is not available.', 'email_unavailable');
  if (code === 'unexpected_failure' || status >= 500 || /sending|smtp|mail/i.test(String(error?.message))) return new HttpError(502, 'We could not send the email right now. Please try again shortly.', 'email_delivery_failed');
  return new HttpError(400, fallback);
}
const invalidOtp = () => new HttpError(400, 'Invalid or expired code.', 'otp_invalid');

const sessionOut = (s: any) => ({
  accessToken: s.access_token, refreshToken: s.refresh_token, expiresAt: s.expires_at,
  user: { id: s.user.id, email: s.user.email },
});

authRouter.post('/signup', sendLimiter, asyncHandler(async (req, res) => {
  const { email: e, password: p } = signupBody.parse(req.body);
  // Supabase sends the verification email (6-digit {{ .Token }} in the template) through its configured custom SMTP.
  const { error } = await supabaseAuth.auth.signUp({
    email: e, password: p, options: { emailRedirectTo: `${config.FRONTEND_ORIGIN}/verify-email` },
  });
  if (error) throw authError(error, 'Could not create the account');
  // Same response whether or not the address already exists (no account enumeration).
  res.status(201).json({ message: 'If this email can be registered, a 6-digit verification code has been sent.' });
}));

authRouter.post('/login', asyncHandler(async (req, res) => {
  const { email: e, password: p } = z.object({ email, password: z.string().min(1).max(72) }).parse(req.body);
  const { data, error } = await supabaseAuth.auth.signInWithPassword({ email: e, password: p });
  if (error || !data.session) {
    if (error?.code === 'email_not_confirmed') throw new HttpError(403, 'Please verify your email first', 'email_not_verified');
    throw new HttpError(401, 'Invalid email or password');
  }
  res.json(sessionOut(data.session));
}));

authRouter.post('/refresh', asyncHandler(async (req, res) => {
  const { refreshToken } = z.object({ refreshToken: z.string().min(1) }).parse(req.body);
  const { data, error } = await supabaseAuth.auth.refreshSession({ refresh_token: refreshToken });
  if (error || !data.session) throw new HttpError(401, 'Session expired');
  res.json(sessionOut(data.session));
}));

authRouter.post('/logout', requireUser, asyncHandler(async (req, res) => {
  await supabaseAdmin.auth.admin.signOut(req.accessToken!, 'global');
  res.status(204).end();
}));

authRouter.post('/verify-email', verifyLimiter, asyncHandler(async (req, res) => {
  const b = parseVerifyEmail(req.body);
  // OTP: Supabase verification type for signup confirmation is 'signup'. Legacy link flow keeps its original type.
  const { data, error } = 'otp' in b
    ? await supabaseAuth.auth.verifyOtp({ email: b.email, token: b.otp, type: 'signup' })
    : await supabaseAuth.auth.verifyOtp({ token_hash: b.tokenHash, type: 'email' });
  if (error?.code === 'otp_expired') throw authError(error, 'Invalid or expired code.');
  if (error || !data.session) throw 'otp' in b ? invalidOtp() : new HttpError(400, 'Verification link is invalid or expired');
  res.json(sessionOut(data.session));
}));

authRouter.post('/resend-verification', sendLimiter, asyncHandler(async (req, res) => {
  const { email: e } = resendBody.parse(req.body);
  const { error } = await supabaseAuth.auth.resend({ type: 'signup', email: e, options: { emailRedirectTo: `${config.FRONTEND_ORIGIN}/verify-email` } });
  if (error && (Number(error.status) >= 500 || error.code === 'over_email_send_rate_limit' || error.code === 'unexpected_failure')) throw authError(error, 'Could not send the code');
  res.json({ message: 'If the account exists and is unverified, a new 6-digit code has been sent.' });
}));

authRouter.post('/forgot-password', sendLimiter, asyncHandler(async (req, res) => {
  const { email: e } = forgotBody.parse(req.body);
  const { error } = await supabaseAuth.auth.resetPasswordForEmail(e, { redirectTo: `${config.FRONTEND_ORIGIN}/reset-password` });
  // Same response whether or not the account exists. Only infrastructure failures (SMTP down, rate limit) are surfaced:
  // they do not depend on whether the address is registered, so they leak nothing.
  if (error && (Number(error.status) >= 500 || error.code === 'over_email_send_rate_limit' || error.code === 'unexpected_failure')) throw authError(error, 'Could not send the code');
  res.json({ message: 'If the account exists, a 6-digit reset code has been sent.' });
}));

authRouter.post('/reset-password', verifyLimiter, asyncHandler(async (req, res) => {
  // Password and OTP are validated together BEFORE the OTP is consumed, so a bad password never burns a valid code.
  const b = parseReset(req.body);
  const { data, error } = 'otp' in b
    ? await supabaseAuth.auth.verifyOtp({ email: b.email, token: b.otp, type: 'recovery' })
    : await supabaseAuth.auth.verifyOtp({ token_hash: b.tokenHash, type: 'recovery' });
  if (error?.code === 'otp_expired') throw authError(error, 'Invalid or expired code.');
  if (error || !data.user || !data.session) throw 'otp' in b ? invalidOtp() : new HttpError(400, 'Reset link is invalid or expired');
  const upd = await supabaseAdmin.auth.admin.updateUserById(data.user.id, { password: b.newPassword });
  if (upd.error) throw authError(upd.error, 'Could not update the password');
  await supabaseAdmin.auth.admin.signOut(data.session.access_token, 'global'); // kill all old sessions
  res.json({ message: 'Password updated. Please log in.' });
}));

/** Email change step 1: Supabase emails a 6-digit code to the NEW address via its configured SMTP. */
authRouter.post('/change-email', requireUser, sendLimiter, asyncHandler(async (req, res) => {
  const { newEmail } = changeEmailBody.parse(req.body);
  if (newEmail === req.user!.email.toLowerCase()) throw new HttpError(400, 'That is already your email address.');
  // Runs as the signed-in user (their access token) so Supabase starts its own email-change flow; no service-role key involved.
  let r: Response;
  try {
    r = await fetch(`${config.SUPABASE_URL}/auth/v1/user`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', apikey: config.SUPABASE_ANON_KEY, Authorization: `Bearer ${req.accessToken}` },
      body: JSON.stringify({ email: newEmail }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch { throw new HttpError(502, 'Could not reach the authentication service. Try again.', 'upstream_unavailable'); }
  if (!r.ok) {
    const d: any = await r.json().catch(() => ({}));
    throw authError({ code: d.error_code ?? d.code, status: r.status, message: d.msg ?? d.message }, 'Could not start the email change');
  }
  res.json({ message: 'A 6-digit code has been sent to the new email address.' });
}));

/** Email change step 2: verify with Supabase type 'email_change'. */
authRouter.post('/verify-email-change', requireUser, verifyLimiter, asyncHandler(async (req, res) => {
  const { newEmail, otp } = verifyEmailChangeBody.parse(req.body);
  const { data, error } = await supabaseAuth.auth.verifyOtp({ email: newEmail, token: otp, type: 'email_change' });
  if (error?.code === 'otp_expired') throw authError(error, 'Invalid or expired code.');
  if (error) throw invalidOtp();
  if (data.user && data.user.id !== req.user!.id) throw new HttpError(403, 'This code does not belong to your account.');
  // With "Secure email change" enabled Supabase also needs a code from the OLD address before the change completes.
  if (!data.session) return res.status(202).json({ pending: true, message: 'Code accepted. Enter the second code sent to your current email address to finish.' });
  res.json(sessionOut(data.session));
}));

authRouter.get('/me', requireUser, (req, res) => res.json(req.user));
