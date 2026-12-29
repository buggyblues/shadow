import { ConversationReadsService } from './services/conversation-reads.service'
import { asClass } from 'awilix'
import { ChannelUseCase } from './usecases/channel.usecase'
import { ChannelDao } from './data/channel.dao'
import { ChannelJoinRequestDao } from './data/channel-join-request.dao'
import { ChannelMemberDao } from './data/channel-member.dao'
import { MessageDao } from './data/message.dao'
import { PollDao } from './data/poll.dao'
import { ChannelService } from './services/channel.service'
import { ChannelAccessService } from './services/channel-access.service'
import { MessageService } from './message-service'
import { PollService } from './services/poll.service'
import { MentionService } from './services/mention.service'
import { VoiceMessageService } from './services/voice-message.service'
import { VoiceChannelService } from './services/voice-channel.service'

export function messagingServices() {
  return {
    conversationReadsService: asClass(ConversationReadsService).singleton(),
    channelUseCase: asClass(ChannelUseCase).singleton(),
    channelDao: asClass(ChannelDao).singleton(),
    channelJoinRequestDao: asClass(ChannelJoinRequestDao).singleton(),
    channelMemberDao: asClass(ChannelMemberDao).singleton(),
    messageDao: asClass(MessageDao).singleton(),
    pollDao: asClass(PollDao).singleton(),
    channelService: asClass(ChannelService).singleton(),
    channelAccessService: asClass(ChannelAccessService).singleton(),
    messageService: asClass(MessageService).singleton(),
    pollService: asClass(PollService).singleton(),
    mentionService: asClass(MentionService).singleton(),
    voiceMessageService: asClass(VoiceMessageService).singleton(),
    voiceChannelService: asClass(VoiceChannelService).singleton(),
  }
}
