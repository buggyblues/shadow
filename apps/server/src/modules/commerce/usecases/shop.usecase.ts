import type { ShopScopeService } from '../services/shop-scope.service'
import { actorUserId as userOf } from '../../../security/actor'
import type { Server as SocketIOServer } from 'socket.io'
import type { ShopSupport } from '../services/shop-support.service'
import { apiError } from '../../../lib/api-error'
import type { AccessService } from '../../../security/access.service'
import type { AuditLogService } from '../../identity/services/audit-log.service'
import type { CartService } from '../services/cart.service'
import type { MessageService } from '../../messaging/message-service'
import type { ServerService } from '../../community/services/server.service'
import type { ShopService } from '../services/shop.service'
import type { SecureUseCaseInput } from '../../../infrastructure/_security-usecase'
import { auditUseCase } from '../../../infrastructure/_security-usecase'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export class ShopUseCase {
  constructor(
    private deps: {
      accessService: AccessService
      auditLogService: AuditLogService
      serverService: ServerService
      shopService: ShopService
      shopScopeService: ShopScopeService
      cartService: CartService
      messageService: MessageService
      shopSupport: ShopSupport
      io: SocketIOServer
    },
  ) {}

  private async resolveServerId(identifier: string): Promise<string> {
    if (UUID_RE.test(identifier)) return identifier
    const server = await this.deps.serverService.getBySlug(identifier)
    return server.id
  }

  private async getOrCreateServerShop(serverId: string) {
    const server = await this.deps.serverService.getById(serverId)
    return this.deps.shopService.getOrCreateShop(server.id, server.name)
  }

  /* ───────── Shop ───────── */

  async getServerShop(input: SecureUseCaseInput & { identifier: string }) {
    const serverId = await this.resolveServerId(input.identifier)
    const shop = await this.getOrCreateServerShop(serverId)
    return this.deps.shopScopeService.requireVisibleShop(shop.id, userOf(input.ctx.actor))
  }

  async updateServerShop(
    input: SecureUseCaseInput & {
      identifier: string
      data: Partial<{
        name: string
        description: string | null
        logoUrl: string | null
        bannerUrl: string | null
        settings: Record<string, unknown>
      }>
    },
  ) {
    return auditUseCase(this.deps, input, {
      action: 'shop.update',
      run: async () => {
        const serverId = await this.resolveServerId(input.identifier)
        await this.deps.accessService.requireServerAdmin(input.ctx.actor, serverId)
        const shop = await this.getOrCreateServerShop(serverId)
        return this.deps.shopSupport.update(serverId, shop.id, userOf(input.ctx.actor), input.data)
      },
    })
  }

  /* ───────── Categories ───────── */

  async getCategories(input: SecureUseCaseInput & { identifier: string }) {
    const serverId = await this.resolveServerId(input.identifier)
    const shop = await this.deps.shopService.getShopByServerId(serverId)
    if (!shop) return []
    await this.deps.shopScopeService.requireVisibleShop(shop.id, userOf(input.ctx.actor))
    return this.deps.shopService.getCategories(shop.id)
  }

  async createCategory(
    input: SecureUseCaseInput & {
      identifier: string
      data: {
        name: string
        slug: string
        parentId?: string
        position?: number
        iconUrl?: string
      }
    },
  ) {
    return auditUseCase(this.deps, input, {
      action: 'category.create',
      run: async () => {
        const serverId = await this.resolveServerId(input.identifier)
        await this.deps.accessService.requireServerAdmin(input.ctx.actor, serverId)
        const shop = await this.getOrCreateServerShop(serverId)
        return this.deps.shopService.createCategory(shop.id, input.data)
      },
    })
  }

  async updateCategory(
    input: SecureUseCaseInput & {
      identifier: string
      categoryId: string
      data: Partial<{
        name: string
        slug: string
        parentId: string | null
        position: number
        iconUrl: string | null
      }>
    },
  ) {
    return auditUseCase(this.deps, input, {
      action: 'category.update',
      run: async () => {
        const serverId = await this.resolveServerId(input.identifier)
        await this.deps.accessService.requireServerAdmin(input.ctx.actor, serverId)
        const shop = await this.getOrCreateServerShop(serverId)
        const category = await this.deps.shopService.updateCategoryInShop(
          shop.id,
          input.categoryId,
          input.data,
        )
        if (!category) throw apiError('CATEGORY_NOT_FOUND', 404)
        return category
      },
    })
  }

  async deleteCategory(
    input: SecureUseCaseInput & {
      identifier: string
      categoryId: string
    },
  ) {
    return auditUseCase(this.deps, input, {
      action: 'category.delete',
      run: async () => {
        const serverId = await this.resolveServerId(input.identifier)
        await this.deps.accessService.requireServerAdmin(input.ctx.actor, serverId)
        const shop = await this.getOrCreateServerShop(serverId)
        await this.deps.shopService.deleteCategoryInShop(shop.id, input.categoryId)
        return { ok: true }
      },
    })
  }

  /* ───────── Cart ───────── */

  async getCart(input: SecureUseCaseInput & { identifier: string; userId: string }) {
    const serverId = await this.resolveServerId(input.identifier)
    const shop = await this.deps.shopService.getShopByServerId(serverId)
    if (!shop) return []
    await this.deps.shopScopeService.requireVisibleShop(shop.id, input.userId)
    return this.deps.cartService.getCart(input.userId, shop.id)
  }

  async addToCart(
    input: SecureUseCaseInput & {
      identifier: string
      userId: string
      productId: string
      skuId?: string
      quantity: number
    },
  ) {
    return auditUseCase(this.deps, input, {
      action: 'cart.add',
      run: async () => {
        const serverId = await this.resolveServerId(input.identifier)
        const shop = await this.getOrCreateServerShop(serverId)
        await this.deps.shopScopeService.requireVisibleShop(shop.id, input.userId)
        return this.deps.cartService.addToCart(
          input.userId,
          shop.id,
          input.productId,
          input.skuId,
          input.quantity,
        )
      },
    })
  }

  /* ───────── Support Ticket ───────── */

  async createSupportTicket(
    input: SecureUseCaseInput & {
      identifier: string
      userId: string
      message: string
      productId?: string
      images?: string[]
    },
  ) {
    return auditUseCase(this.deps, input, {
      action: 'support.ticket.create',
      run: async () => {
        const serverId = await this.resolveServerId(input.identifier)
        if (input.userId !== userOf(input.ctx.actor)) throw apiError('FORBIDDEN', 403)
        await this.deps.accessService.requireServerRole(input.ctx.actor, serverId, 'member')
        const shop = await this.getOrCreateServerShop(serverId)
        const {
          channel: ch,
          participants,
          owner,
          bot,
        } = await this.deps.shopSupport.open(serverId, shop.id, input.userId, input.productId)
        const prefix = input.productId ? `商品(${input.productId})` : '通用咨询'
        const mentionLine = [owner, bot]
          .filter((m) => m && m.id !== input.userId)
          .map((m) => '@' + m!.username)
          .join(' ')
        const content = [
          `[商城客服] ${prefix}`,
          mentionLine ? `请协助处理：${mentionLine}` : '',
          input.message,
        ]
          .filter(Boolean)
          .join('\n')

        const attachments = (input.images || []).map((url, idx) => ({
          filename: `support-image-${idx + 1}.png`,
          url,
          contentType: 'image/png',
          size: 0,
        }))

        const message = await this.deps.messageService.send(ch.id, input.userId, {
          content,
          attachments: attachments.length > 0 ? attachments : undefined,
        })

        // New support participants may not have joined the Socket.IO room.
        // Resolve recipients again after commit, including Bot rotation.
        const recipients = await this.deps.shopSupport.recipients(ch.id, participants)
        if (recipients.length) {
          const rooms = recipients.map((id) => 'user:' + id)
          this.deps.io.to(rooms).emit('channel:member-added', { channelId: ch.id, serverId })
          this.deps.io.to(rooms).emit('message:new', message)
        }
        const ownerId = owner.id
        const botId = bot?.id ?? null
        const botStatus = bot?.status ?? null
        const botReady = botStatus === 'running'
        return {
          ok: true,
          channelId: ch.id,
          channelName: ch.name,
          ownerUserId: ownerId,
          botUserId: botId,
          botStatus,
          botReady,
        }
      },
    })
  }
}
