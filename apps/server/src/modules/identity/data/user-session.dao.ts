import { liveDevice } from '../../../security/human-credential'
import { and, desc, eq, isNull } from 'drizzle-orm'
import { apiError } from '../../../lib/api-error'
import type { Database, DatabaseTransaction } from '../../../db'
import { users, userSessions } from '../../../db/schema'

export interface UserSessionDevice {
  deviceName?: string | null
  userAgent?: string | null
  ipAddress?: string | null
}

type DeviceInsert = UserSessionDevice & {
  id: string
  userId: string
  refreshTokenHash: string
  credentialExpiresAt: Date | null
}
export async function createDevice(
  tx: DatabaseTransaction,
  data: DeviceInsert,
  expectedPasswordHash?: string,
) {
  // A password change racing an already verified login must win. Either
  // this device commits first and is revoked, or the verifier must retry.
  const [owner] = await tx
    .select({ hash: users.passwordHash })
    .from(users)
    .where(and(eq(users.id, data.userId), eq(users.isBot, false), isNull(users.suspendedAt)))
    .for('share')
  if (!owner || (expectedPasswordHash !== undefined && owner.hash !== expectedPasswordHash))
    throw apiError('SESSION_REVOKED', 401)
  const [device] = await tx.insert(userSessions).values(data).returning()
  return device
}

export class UserSessionDao {
  constructor(private deps: { db: Database }) {}

  private get db() {
    return this.deps.db
  }

  create(data: DeviceInsert, expectedPasswordHash?: string) {
    return this.db.transaction((tx) => createDevice(tx, data, expectedPasswordHash))
  }

  isLive(userId: string, id: string) {
    return liveDevice(this.db, userId, id)
  }

  async findById(id: string) {
    const result = await this.db.select().from(userSessions).where(eq(userSessions.id, id)).limit(1)
    return result[0] ?? null
  }

  async listByUserId(userId: string) {
    return this.db
      .select()
      .from(userSessions)
      .where(eq(userSessions.userId, userId))
      .orderBy(desc(userSessions.lastSeenAt), desc(userSessions.createdAt))
  }

  async listActiveByUserId(userId: string) {
    return this.db
      .select()
      .from(userSessions)
      .where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt)))
      .orderBy(desc(userSessions.lastSeenAt), desc(userSessions.createdAt))
  }

  async updateRefreshTokenHash(
    id: string,
    refreshTokenHash: string,
    device: UserSessionDevice | undefined,
    userId: string,
    previous: string,
    credentialExpiresAt: Date,
  ) {
    const result = await this.db
      .update(userSessions)
      .set({
        refreshTokenHash,
        credentialExpiresAt,
        ...(device?.deviceName !== undefined ? { deviceName: device.deviceName } : {}),
        ...(device?.userAgent !== undefined ? { userAgent: device.userAgent } : {}),
        ...(device?.ipAddress !== undefined ? { ipAddress: device.ipAddress } : {}),
        lastSeenAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(userSessions.id, id),
          eq(userSessions.userId, userId),
          isNull(userSessions.revokedAt),
          eq(userSessions.refreshTokenHash, previous),
        ),
      )
      .returning()
    return result[0] ?? null
  }

  async touch(id: string) {
    await this.db
      .update(userSessions)
      .set({ lastSeenAt: new Date(), updatedAt: new Date() })
      .where(eq(userSessions.id, id))
  }

  async revoke(id: string, userId: string) {
    const result = await this.db
      .update(userSessions)
      .set({ revokedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(userSessions.id, id),
          eq(userSessions.userId, userId),
          isNull(userSessions.revokedAt),
        ),
      )
      .returning()
    return result[0] ?? null
  }

  async revokeAllByUserId(userId: string) {
    await this.db
      .update(userSessions)
      .set({ revokedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt)))
  }
}
