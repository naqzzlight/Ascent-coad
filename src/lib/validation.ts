import { z } from 'zod';

/** Single source of truth for auth input rules (frontend mirrors these; the backend never trusts the frontend). */
export const PASSWORD_MIN = 5;
export const PASSWORD_MAX = 72; // bcrypt limit used by Supabase
export const OTP_LENGTH = 6;

export const emailSchema = z.string().trim().toLowerCase().email().max(254);

export const passwordSchema = z
  .string()
  .min(PASSWORD_MIN, `Password must be at least ${PASSWORD_MIN} characters`)
  .max(PASSWORD_MAX, `Password must be ${PASSWORD_MAX} characters or fewer`);

/** Exactly six ASCII digits. Deliberately NOT trimmed: spaces, letters and symbols are rejected, not cleaned. */
export const otpSchema = z.string().regex(/^[0-9]{6}$/, 'OTP must be exactly 6 digits (0-9)');

const tokenHashSchema = z.string().min(10).max(500);

export const signupBody = z.object({ email: emailSchema, password: passwordSchema });
export const resendBody = z.object({ email: emailSchema });
export const forgotBody = z.object({ email: emailSchema });
const verifyOtpBody = z.object({ email: emailSchema, otp: otpSchema });
const verifyLinkBody = z.object({ tokenHash: tokenHashSchema });
const resetOtpBody = z.object({ email: emailSchema, otp: otpSchema, newPassword: passwordSchema });
const resetLinkBody = z.object({ tokenHash: tokenHashSchema, newPassword: passwordSchema });
const hasTokenHash = (b: unknown) => typeof b === 'object' && b !== null && 'tokenHash' in b;

/** New flow: {email, otp}. Legacy link flow: {tokenHash}. Chosen by body shape so error messages stay field-specific. */
export const parseVerifyEmail = (b: unknown) => (hasTokenHash(b) ? verifyLinkBody.parse(b) : verifyOtpBody.parse(b));
export const parseReset = (b: unknown) => (hasTokenHash(b) ? resetLinkBody.parse(b) : resetOtpBody.parse(b));
export const changeEmailBody = z.object({ newEmail: emailSchema });
export const verifyEmailChangeBody = z.object({ newEmail: emailSchema, otp: otpSchema });
