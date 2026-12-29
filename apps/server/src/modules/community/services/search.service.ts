import type { MessageDao } from '../../messaging/data/message.dao'
import { resolveAvatarUrl } from '../../../lib/avatar-url'
import { actorUserId, type ActorInput } from '../../../security/actor'
import type { MediaService } from '../../storage/services/media.service'
import type { PolicyService } from '../../identity/services/policy.service'
import { apiError } from '../../../lib/api-error'

export class SearchService {
  constructor(
    private deps: {
      messageDao: MessageDao
      policyService: PolicyService
      mediaService: Pick<MediaService, 'resolveMediaUrl'>
    },
  ) {}
  async searchMessages(
    actor: ActorInput,
    query: string,
    filters: Parameters<MessageDao['search']>[2],
  ) {
    const { serverId, channelId, limit, offset } = filters
    if (channelId) {
      const { channel } = await this.deps.policyService.requireChannelRead(actor, channelId)
      if (serverId && channel.serverId !== serverId) throw apiError('CHANNEL_SPACE_MISMATCH', 400)
    } else if (serverId) await this.deps.policyService.requireServerMember(actor, serverId)
    const rows = await this.deps.messageDao.search(actorUserId(actor), query, filters)
    return {
      messages: rows.slice(0, limit).map((message) => ({
        ...message,
        author: message.author
          ? {
              ...message.author,
              avatarUrl: resolveAvatarUrl(this.deps.mediaService, message.author.avatarUrl),
            }
          : null,
      })),
      nextOffset: rows.length > limit ? offset + limit : null,
    }
  }
}
