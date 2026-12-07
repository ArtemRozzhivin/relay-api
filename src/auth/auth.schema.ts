import z from 'zod';
import { accountEmail } from '../common/validation/email.js';

export const loginSchema = z
  .object({ email: accountEmail(), password: z.string().min(8) })
  .strict();

export type LoginInput = z.infer<typeof loginSchema>;

export const registerSchema = z
  .object({
    email: accountEmail(),
    password: z.string().min(8),
  })
  .strict();

export type RegisterInput = z.infer<typeof registerSchema>;

export const refreshSchema = z
  .object({ refreshToken: z.string().min(1) })
  .strict();

export type RefreshInput = z.infer<typeof refreshSchema>;
