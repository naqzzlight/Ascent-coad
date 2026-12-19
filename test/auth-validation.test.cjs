const test = require('node:test');
const assert = require('node:assert');
const v = require('../dist/lib/validation.js');

const bad = (fn) => assert.throws(fn);
const issues = (fn) => { try { fn(); return []; } catch (e) { return e.issues.map((i) => `${i.path.join('.')}: ${i.message}`); } };

test('password: minimum is exactly 5 characters, maximum 72', () => {
  assert.strictEqual(v.PASSWORD_MIN, 5);
  for (const ok of ['12345', 'abcde', 'a b c', 'x'.repeat(72)]) assert.doesNotThrow(() => v.passwordSchema.parse(ok), ok);
  for (const no of ['', '1', '1234', 'abcd', 'x'.repeat(73)]) bad(() => v.passwordSchema.parse(no));
  assert.match(issues(() => v.passwordSchema.parse('1234'))[0], /at least 5 characters/);
});

test('signup applies the 5-character rule and rejects the old 8-char assumption in reverse', () => {
  assert.doesNotThrow(() => v.signupBody.parse({ email: 'a@b.co', password: '12345' }));
  assert.match(issues(() => v.signupBody.parse({ email: 'a@b.co', password: '1234' })).join(), /password: Password must be at least 5/);
});

test('OTP: exactly six ASCII digits only', () => {
  for (const ok of ['000000', '123456', '999999']) assert.doesNotThrow(() => v.otpSchema.parse(ok), ok);
  for (const no of ['', '12345', '1234567', '12345a', 'abcdef', '12 456', ' 12345', '123456 ', '123-56', '１２３４５６', '12345\n', '1e5000', null, 123456, undefined]) bad(() => v.otpSchema.parse(no));
});

test('verify-email / reset-password / email-change bodies enforce OTP and password rules', () => {
  assert.doesNotThrow(() => v.parseVerifyEmail({ email: 'a@b.co', otp: '123456' }));
  bad(() => v.parseVerifyEmail({ email: 'a@b.co', otp: '12345' }));
  bad(() => v.parseVerifyEmail({ email: 'a@b.co', otp: '12345a' }));
  assert.doesNotThrow(() => v.parseReset({ email: 'a@b.co', otp: '123456', newPassword: '12345' }));
  bad(() => v.parseReset({ email: 'a@b.co', otp: '123456', newPassword: '1234' }));
  bad(() => v.parseReset({ email: 'a@b.co', otp: '1234567', newPassword: '12345' }));
  assert.doesNotThrow(() => v.verifyEmailChangeBody.parse({ newEmail: 'n@b.co', otp: '654321' }));
  bad(() => v.verifyEmailChangeBody.parse({ newEmail: 'n@b.co', otp: '65432' }));
  bad(() => v.changeEmailBody.parse({ newEmail: 'not-an-email' }));
});

test('a bad password error is not hidden by a later OTP check (both are reported)', () => {
  const i = issues(() => v.parseReset({ email: 'a@b.co', otp: '12', newPassword: '1' }));
  assert.ok(i.some((x) => x.startsWith('newPassword:')), i.join());
  assert.ok(i.some((x) => x.startsWith('otp:')), i.join());
});

test('legacy link-based bodies still validate (backward compatible)', () => {
  assert.doesNotThrow(() => v.parseVerifyEmail({ tokenHash: 'x'.repeat(20) }));
  assert.doesNotThrow(() => v.parseReset({ tokenHash: 'x'.repeat(20), newPassword: '12345' }));
  bad(() => v.parseReset({ tokenHash: 'x'.repeat(20), newPassword: '1234' }));
});
