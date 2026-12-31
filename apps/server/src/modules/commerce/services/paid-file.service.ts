import { credentialRevision, delegatedCredential } from '../../../security/human-credential'
import { actorUserId, type Actor } from '../../../security/actor'
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import type { WorkspaceNodeDao } from '../../storage/data/workspace-node.dao'
import type { Database } from '../../../db'
import { paidFileGrants } from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import type { EntitlementAccessService } from './entitlement-access.service'
import type { MediaService } from '../../storage/services/media.service'

function tokenDigest(token: string) {
  return createHash('sha256').update(token).digest()
}
const DEFAULT_GRANT_SECONDS = 5 * 60
const PAID_FILE_OPEN_CAPABILITIES = ['view', 'use', 'download']

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export class PaidFileService {
  constructor(
    private deps: {
      db: Database
      workspaceNodeDao: WorkspaceNodeDao
      entitlementAccessService: EntitlementAccessService
      mediaService: MediaService
    },
  ) {}

  private get db() {
    return this.deps.db
  }

  private async getFileOrThrow(fileId: string) {
    const node = await this.deps.workspaceNodeDao.findById(fileId)
    if (!node || node.kind !== 'file') throw apiError('PAID_FILE_NOT_FOUND', 404)
    return node
  }

  private async findViewerAccess(userId: string, fileId: string) {
    return this.deps.entitlementAccessService.checkResourceAccess({
      userId,
      resourceType: 'workspace_file',
      resourceId: fileId,
      capabilities: PAID_FILE_OPEN_CAPABILITIES,
    })
  }

  async getFileState(userId: string, fileId: string) {
    const node = await this.getFileOrThrow(fileId)
    const access = await this.findViewerAccess(userId, fileId)
    const flags = asRecord(node.flags)
    return {
      file: {
        id: node.id,
        name: access.allowed ? node.name : '',
        mime: access.allowed ? node.mime : null,
        sizeBytes: access.allowed ? node.sizeBytes : null,
        previewUrl: null,
        paywalled: flags.paywall === true || flags.paidFile === true,
      },
      entitlement: access.entitlement
        ? {
            id: access.entitlement.id,
            status: access.entitlement.status,
            expiresAt: access.entitlement.expiresAt,
            capability: access.entitlement.capability,
          }
        : null,
      hasAccess: access.allowed,
    }
  }

  async openPaidFile(actor: Actor, fileId: string) {
    const userId = actorUserId(actor)
    await this.getFileOrThrow(fileId)
    const access = await this.findViewerAccess(userId, fileId)
    if (!access.allowed || !access.entitlement) {
      throw apiError('PAID_FILE_ENTITLEMENT_REQUIRED', 403)
    }

    const authority = await delegatedCredential(this.db, actor)
    if (!authority) throw apiError('PAID_FILE_SESSION_REQUIRED', 401)
    const token = randomBytes(24).toString('base64url')
    const expiresAt = new Date(Date.now() + DEFAULT_GRANT_SECONDS * 1000)
    const [grant] = await this.db
      .insert(paidFileGrants)
      .values({
        fileId,
        userId,
        entitlementId: access.entitlement.id,
        expiresAt,
        metadata: { tokenHash: tokenDigest(token).toString('hex'), authority },
      })
      .returning()
    if (!grant) throw apiError('PAID_FILE_GRANT_CREATE_FAILED', 500)
    return {
      grant: {
        id: grant.id,
        fileId: grant.fileId,
        status: grant.status,
        expiresAt: grant.expiresAt,
      },
      grantToken: token,
      viewerUrl: `/api/paid-files/${fileId}/view/${grant.id}`,
    }
  }

  async readGrantFile(input: { fileId: string; grantId: string; token?: string | null }) {
    const [grant] = await this.db
      .select()
      .from(paidFileGrants)
      .where(and(eq(paidFileGrants.id, input.grantId), eq(paidFileGrants.fileId, input.fileId)))
      .limit(1)
    if (!grant) throw apiError('PAID_FILE_GRANT_NOT_FOUND', 404)

    const metadata = asRecord(grant.metadata)
    const digest =
      typeof metadata.tokenHash === 'string'
        ? Buffer.from(metadata.tokenHash, 'hex')
        : typeof metadata.token === 'string'
          ? tokenDigest(metadata.token)
          : null
    if (
      !input.token ||
      !digest ||
      digest.length !== 32 ||
      !timingSafeEqual(digest, tokenDigest(input.token))
    ) {
      throw apiError('PAID_FILE_GRANT_INVALID', 403)
    }
    if (grant.status !== 'active' || grant.expiresAt.getTime() <= Date.now()) {
      if (grant.status === 'active') {
        await this.db
          .update(paidFileGrants)
          .set({ status: 'expired', updatedAt: new Date() })
          .where(eq(paidFileGrants.id, grant.id))
      }
      throw apiError('PAID_FILE_GRANT_EXPIRED', 403)
    }

    const authority = asRecord(metadata.authority)
    const requireAccess = async () => {
      if (
        grant.expiresAt.getTime() <= Date.now() ||
        typeof authority.kind !== 'string' ||
        typeof authority.key !== 'string' ||
        typeof authority.revision !== 'string' ||
        (await credentialRevision(this.db, grant.userId, authority.kind, authority.key)) !==
          authority.revision
      )
        throw apiError('PAID_FILE_GRANT_EXPIRED', 403)
      await this.requireEntitlement(grant.userId, grant.entitlementId, input.fileId)
    }
    await requireAccess()
    const read = await this.readFile(input.fileId)
    const [current] = await this.db
      .select()
      .from(paidFileGrants)
      .where(eq(paidFileGrants.id, grant.id))
      .limit(1)
    if (current?.status !== 'active' || current.revokedAt)
      throw apiError('PAID_FILE_GRANT_EXPIRED', 403)
    await requireAccess()
    return read
  }

  private async requireEntitlement(userId: string, entitlementId: string, fileId: string) {
    const access = await this.deps.entitlementAccessService.checkResourceAccess({
      userId,
      entitlementId,
      resourceType: 'workspace_file',
      resourceId: fileId,
      capabilities: PAID_FILE_OPEN_CAPABILITIES,
    })
    if (!access.allowed || access.entitlement?.id !== entitlementId)
      throw apiError('PAID_FILE_ENTITLEMENT_REQUIRED', 403)
  }

  async downloadPurchasedFile(userId: string, entitlementId: string, fileId: string) {
    await this.requireEntitlement(userId, entitlementId, fileId)
    const read = await this.readFile(fileId)
    await this.requireEntitlement(userId, entitlementId, fileId)
    return read
  }

  private async readFile(fileId: string) {
    const node = await this.getFileOrThrow(fileId)
    if (!node.contentRef) throw apiError('PAID_FILE_CONTENT_MISSING', 404)
    const buffer = await this.deps.mediaService.getFileBuffer(node.contentRef)
    if (!buffer) throw apiError('PAID_FILE_CONTENT_MISSING', 404)
    return {
      file: node,
      buffer,
    }
  }
}
