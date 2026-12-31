import { createHash, randomUUID } from 'node:crypto'
import { compare, hash } from 'bcryptjs'
import type { UserDao, ProvisionUser } from '../data/user.dao'
import type { UserSessionDao, UserSessionDevice } from '../data/user-session.dao'
import { randomFixedDigits } from '../../../lib/id'
import { signAccessToken, signRefreshToken, verifyToken } from '../../../lib/jwt'
import type { LoginInput, RegisterInput } from '../validation/auth.schema'

export function normalizeEmail(email: string) {
  return email.trim().toLowerCase()
}

export function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex')
}

// All entrypoints issue and rotate human devices through the same store.
export class AccountCredentials {
  constructor(private deps: { userDao: UserDao; userSessionDao: UserSessionDao }) {}

  async createSessionTokens(
    user: { id: string; email: string; username: string; passwordHash?: string },
    device?: UserSessionDevice,
    sessionId: string = randomUUID(),
    previousHash?: string,
  ) {
    const payload = {
      userId: user.id,
      email: user.email,
      username: user.username,
      sessionId,
    }
    const accessToken = signAccessToken(payload)
    const refreshToken = signRefreshToken(payload)
    const refreshTokenHash = hashToken(refreshToken)
    const credentialExpiresAt = new Date(
      1000 *
        Math.max(
          verifyToken(refreshToken, 'refresh').exp!,
          verifyToken(accessToken, 'access').exp!,
        ),
    )
    device = {
      deviceName: device?.deviceName?.slice(0, 128),
      userAgent: device?.userAgent?.slice(0, 512),
      ipAddress: device?.ipAddress?.slice(0, 64),
    }
    if (previousHash !== undefined) {
      const updated = await this.deps.userSessionDao.updateRefreshTokenHash(
        sessionId,
        refreshTokenHash,
        device,
        user.id,
        previousHash,
        credentialExpiresAt,
      )
      if (!updated)
        throw Object.assign(new Error('Invalid refresh token'), {
          status: 401,
          code: 'REFRESH_TOKEN_INVALID',
        })
    } else {
      await this.deps.userSessionDao.create(
        {
          id: sessionId,
          userId: user.id,
          refreshTokenHash,
          credentialExpiresAt,
          deviceName: device?.deviceName,
          userAgent: device?.userAgent,
          ipAddress: device?.ipAddress,
        },
        user.passwordHash,
      )
    }
    return { accessToken, refreshToken, sessionId }
  }

  async generateUniqueUsername(email: string) {
    const emailLocalPart = email.split('@')[0] ?? 'user'
    const prefix = emailLocalPart.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24) || 'user'
    for (let attempt = 0; attempt < 10; attempt++) {
      const suffix = randomFixedDigits(6)
      const candidate = `${prefix}_${suffix}`
      const existing = await this.deps.userDao.findByUsername(candidate)
      if (!existing) return candidate
    }
    throw Object.assign(new Error('Failed to generate unique username'), { status: 500 })
  }

  async registerUser(input: RegisterInput, provision?: ProvisionUser) {
    const { userDao } = this.deps
    // Check existing email
    const email = normalizeEmail(input.email)
    const existingEmail = await userDao.findByEmail(email)
    if (existingEmail) {
      throw Object.assign(new Error('Email already in use'), { status: 409 })
    }

    // Auto-generate username if not provided
    let username = input.username
    if (!username) {
      username = await this.generateUniqueUsername(email)
    } else {
      // Check existing username only when explicitly provided
      const existingUsername = await userDao.findByUsername(username)
      if (existingUsername) {
        throw Object.assign(new Error('Username already taken'), { status: 409 })
      }
    }

    // Hash password
    const passwordHash = await hash(input.password, 12)

    return userDao.create(
      { email, username, passwordHash, displayName: input.displayName },
      provision,
    )
  }

  async verifyPassword(input: LoginInput) {
    const { userDao } = this.deps
    // Public handles are editable. Only the account's address or its login
    // username can authenticate. The two input formats are disjoint.
    const key = input.email.trim()
    const user = key.includes('@')
      ? await userDao.findByEmail(normalizeEmail(key))
      : await userDao.findByUsername(key)
    if (!user) {
      throw Object.assign(new Error('Invalid credentials'), { status: 401 })
    }

    const valid = await compare(input.password, user.passwordHash)
    if (!valid) {
      throw Object.assign(new Error('Invalid credentials'), { status: 401 })
    }

    if (user.isBot || user.suspendedAt)
      throw Object.assign(new Error('Invalid credentials'), { status: 401 })
    return user
  }
}
