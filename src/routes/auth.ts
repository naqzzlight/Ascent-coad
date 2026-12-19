import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config';
import { supabaseAdmin, supabaseAuth } from '../lib/clients';
import { HttpError, asyncHandler } from '../lib/errors';
import { requireUser } from '../middleware/auth';

export const authRouter = Router();
const email = z.string().trim().toLowerCase().email().max(254);
const password = z.string().min(8).max(72);

const sessionOut = (s: any) => ({
  accessToken: s.access_token, refreshToken: s.refresh_token, expiresAt: s.expires_at,
  user: { id: s.user.id, email: s.user.email },
});

authRouter.post('/signup', asyncHandler(async (req, res) => {
  const { email: e, password: p } = z.object({ email, password }).parse(req.body);
  const { error } = await supabaseAuth.auth.signUp({
    email: e, password: p, options: { emailRedirectTo: `${config.FRONTEND_ORIGIN}/verify-email` },
  });
  if (error) throw new HttpError(400, error.message);
  // Same response whether or not the address already exists (no account enumeration).
  res.status(201).json({ message: 'If this email can be registered, a verification link has been sent.' });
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

authRouter.post('/verify-email', asyncHandler(async (req, res) => {
  const { tokenHash } = z.object({ tokenHash: z.string().min(10).max(500) }).parse(req.body);
  const { data, error } = await supabaseAuth.auth.verifyOtp({ token_hash: tokenHash, type: 'email' });
  if (error || !data.session) throw new HttpError(400, 'Verification link is invalid or expired');
  res.json(sessionOut(data.session));
}));

authRouter.post('/resend-verification', asyncHandler(async (req, res) => {
  const { email: e } = z.object({ email }).parse(req.body);
  await supabaseAuth.auth.resend({ type: 'signup', email: e, options: { emailRedirectTo: `${config.FRONTEND_ORIGIN}/verify-email` } });
  res.json({ message: 'If the account exists and is unverified, a new link has been sent.' });
}));

authRouter.post('/forgot-password', asyncHandler(async (req, res) => {
  const { email: e } = z.object({ email }).parse(req.body);
  await supabaseAuth.auth.resetPasswordForEmail(e, { redirectTo: `${config.FRONTEND_ORIGIN}/reset-password` });
  res.json({ message: 'If the account exists, a reset link has been sent.' });
}));

authRouter.post('/reset-password', asyncHandler(async (req, res) => {
  const { tokenHash, newPassword } = z.object({ tokenHash: z.string().min(10).max(500), newPassword: password }).parse(req.body);
  const { data, error } = await supabaseAuth.auth.verifyOtp({ token_hash: tokenHash, type: 'recovery' });
  if (error || !data.user) throw new HttpError(400, 'Reset link is invalid or expired');
  const upd = await supabaseAdmin.auth.admin.updateUserById(data.user.id, { password: newPassword });
  if (upd.error) throw new HttpError(400, upd.error.message);
  await supabaseAdmin.auth.admin.signOut(data.session!.access_token, 'global'); // kill all old sessions
  res.json({ message: 'Password updated. Please log in.' });
}));

authRouter.get('/me', requireUser, (req, res) => res.json(req.user));
