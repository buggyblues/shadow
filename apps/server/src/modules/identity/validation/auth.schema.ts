import { z } from 'zod'

const passwordInput = z
  .string()
  .min(1)
  .max(72)
  .refine((value) => Buffer.byteLength(value) <= 72)
export const accountPassword = passwordInput.refine((value) => Array.from(value).length >= 12)
const address = z.string().trim().toLowerCase().email().max(255)

export const registerSchema = z
  .object({
    email: address,
    username: z
      .string()
      .min(3, 'Username must be at least 3 characters')
      .max(32, 'Username must be at most 32 characters')
      .regex(
        /^[a-zA-Z0-9_-]+$/,
        'Username can only contain letters, numbers, hyphens and underscores',
      )
      .optional(),
    password: accountPassword,
    displayName: z.string().max(64).optional(),
    inviteCode: z.string().max(64).optional(),
  })
  .strict()

export const loginSchema = z
  .object({
    email: z.string().trim().min(1).max(255),
    password: passwordInput,
  })
  .strict()

export const emailLoginStartSchema = z.object({
  email: address,
  locale: z.string().max(16).optional(),
})

export const emailLoginVerifySchema = z.object({
  email: address,
  code: z.string().min(4).max(12),
  displayName: z.string().max(64).optional(),
})

export const passwordResetStartSchema = z.object({
  email: address,
  locale: z.string().max(16).optional(),
})

export const passwordResetCompleteSchema = z
  .object({
    token: z.string().min(32, 'Reset token is required').max(512, 'Reset token is too long'),
    newPassword: accountPassword,
    confirmPassword: z.string().min(1, 'Password confirmation is required'),
  })
  .refine((data) => data.newPassword === data.confirmPassword, {
    message: 'Passwords do not match',
    path: ['confirmPassword'],
  })

export const googleIdTokenSchema = z.object({
  credential: z.string().min(1),
})

export const changePasswordSchema = z
  .object({
    oldPassword: passwordInput,
    newPassword: accountPassword,
    confirmPassword: z.string().min(1).optional(),
  })
  .strict()
  .refine((v) => v.confirmPassword === undefined || v.confirmPassword === v.newPassword, {
    message: 'Passwords do not match',
    path: ['confirmPassword'],
  })

export type RegisterInput = z.infer<typeof registerSchema>
export type LoginInput = z.infer<typeof loginSchema>
export type EmailLoginStartInput = z.infer<typeof emailLoginStartSchema>
export type EmailLoginVerifyInput = z.infer<typeof emailLoginVerifySchema>
export type PasswordResetStartInput = z.infer<typeof passwordResetStartSchema>
export type PasswordResetCompleteInput = z.infer<typeof passwordResetCompleteSchema>
export type GoogleIdTokenInput = z.infer<typeof googleIdTokenSchema>
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>
