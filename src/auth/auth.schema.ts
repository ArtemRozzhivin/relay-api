import z from 'zod';
import { accountEmail } from '../common/validation/email.js';

export const loginSchema = z
  .object({ email: accountEmail(), password: z.string().min(8) })
  .strict();

export type LoginInput = z.infer<typeof loginSchema>;

// What a new password must be, at registration and at a change alike.
const newPassword = z.string().min(8);

export const registerSchema = z
  .object({
    email: accountEmail(),
    password: newPassword,
  })
  .strict();

export type RegisterInput = z.infer<typeof registerSchema>;

export const refreshSchema = z
  .object({ refreshToken: z.string().min(1) })
  .strict();

export type RefreshInput = z.infer<typeof refreshSchema>;

export const changePasswordSchema = z
  .object({
    // Checked, not validated: whatever the account holds is what to match.
    currentPassword: z.string().min(1),
    newPassword,
  })
  .strict();

export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
