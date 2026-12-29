import type { VoiceParticipant } from '../voice-participant'
import { applyVoiceCommand, EMPTY_GRACE_MS, STALE_PARTICIPANT_MS } from '../data/voice-presence'
import { createHash } from 'node:crypto'
import * as AgoraAccessToken from 'agora-access-token'
import type { Logger } from 'pino'
import type { RedisClientType } from 'redis'
import type { ChannelDao } from '../data/channel.dao'
import type { UserDao } from '../../identity/data/user.dao'
import { resolveAvatarUrl } from '../../../lib/avatar-url'
import { getRedisClient } from '../../../infrastructure/redis'
import { type ActorInput, actorUserId } from '../../../security/actor'
import type { MediaService } from '../../storage/services/media.service'
import type { PolicyService } from '../../identity/services/policy.service'

const TOKEN_TTL_SECONDS = 60 * 60
type AgoraAccessTokenModule = typeof AgoraAccessToken & {
  default?: typeof AgoraAccessToken
}

const agoraTokenModule = AgoraAccessToken as AgoraAccessTokenModule
const RtcTokenBuilder =
  agoraTokenModule.RtcTokenBuilder ?? agoraTokenModule.default?.RtcTokenBuilder
const RtcRole = agoraTokenModule.RtcRole ?? agoraTokenModule.default?.RtcRole

export type { VoiceParticipant } from '../voice-participant'

export type VoiceChannelCredentials = {
  appId: string
  channelId: string
  agoraChannelName: string
  uid: number
  screenUid: number
  token: string | null
  screenToken: string | null
  expiresAt: string | null
}

export type VoiceChannelState = {
  channelId: string
  agoraChannelName: string
  participants: VoiceParticipant[]
  participantCount: number
  emptySince: string | null
  graceEndsAt: string | null
}

type ParticipantSelector = {
  clientId?: string | null
}

type JoinOptions = ParticipantSelector & {
  muted?: boolean
  deafened?: boolean
}

type ChannelSession = {
  channelId: string
  agoraChannelName: string
  participants: Map<string, VoiceParticipant>
  emptySince: number | null
}

function participantId(userId: string, clientId?: string | null) {
  return `${userId}:${clientId?.trim() || 'default'}`
}

function disconnected() {
  return Object.assign(new Error('Not connected to this voice channel'), {
    status: 409,
    code: 'VOICE_NOT_CONNECTED',
  })
}

export class VoiceChannelService {
  private sessions = new Map<string, ChannelSession>()
  private redisFailureLogged = false

  constructor(
    private deps: {
      channelDao: ChannelDao
      userDao: UserDao
      policyService: PolicyService
      mediaService?: Pick<MediaService, 'resolveMediaUrl'>
      logger: Logger
    },
  ) {}

  private get appId() {
    return process.env.AGORA_APP_ID ?? ''
  }

  private get appCertificate() {
    return process.env.AGORA_APP_CERTIFICATE ?? ''
  }

  private async redis(): Promise<RedisClientType | null> {
    if (!process.env.REDIS_URL?.trim()) return null
    try {
      const redis = await getRedisClient()
      if (redis) return redis
    } catch {
      // A configured deployment cannot safely split presence across processes.
    }
    if (!this.redisFailureLogged) {
      this.deps.logger.warn('Shared voice presence is unavailable')
      this.redisFailureLogged = true
    }
    throw Object.assign(new Error('Shared voice presence is unavailable'), {
      status: 503,
      code: 'VOICE_PRESENCE_UNAVAILABLE',
    })
  }

  private assertConfigured() {
    if (!this.appId) {
      throw Object.assign(new Error('Agora RTC is not configured'), {
        status: 503,
        code: 'VOICE_RTC_NOT_CONFIGURED',
      })
    }
    if (!RtcTokenBuilder || !RtcRole) {
      throw Object.assign(new Error('Agora token builder is unavailable'), {
        status: 503,
        code: 'VOICE_RTC_NOT_CONFIGURED',
      })
    }
  }

  private agoraChannelName(channelId: string) {
    return `shadow_${channelId.replaceAll('-', '')}`
  }

  private stableUid(seed: string) {
    const hash = createHash('sha256').update(seed).digest()
    const value = hash.readUInt32BE(0)
    return value === 0 ? 1 : value
  }

  private buildToken(channelName: string, uid: number) {
    if (!this.appCertificate) return null
    const expiresAtSeconds = Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS
    return RtcTokenBuilder!.buildTokenWithUid(
      this.appId,
      this.appCertificate,
      channelName,
      uid,
      RtcRole!.PUBLISHER,
      expiresAtSeconds,
    )
  }

  private tokenExpiry() {
    if (!this.appCertificate) return null
    return new Date(Date.now() + TOKEN_TTL_SECONDS * 1000).toISOString()
  }

  private getOrCreateSession(channelId: string) {
    let session = this.sessions.get(channelId)
    if (!session) {
      session = {
        channelId,
        agoraChannelName: this.agoraChannelName(channelId),
        participants: new Map(),
        emptySince: null,
      }
      this.sessions.set(channelId, session)
    }
    return session
  }

  private serialize(session: ChannelSession): VoiceChannelState {
    const participants = [...session.participants.values()].sort((a, b) =>
      a.joinedAt.localeCompare(b.joinedAt),
    )
    return {
      channelId: session.channelId,
      agoraChannelName: session.agoraChannelName,
      participants,
      participantCount: participants.length,
      emptySince: session.emptySince ? new Date(session.emptySince).toISOString() : null,
      graceEndsAt: session.emptySince
        ? new Date(session.emptySince + EMPTY_GRACE_MS).toISOString()
        : null,
    }
  }

  private async requireVoiceChannel(actor: ActorInput, channelId: string) {
    const { channel } = await this.deps.policyService.requireChannelRead(actor, channelId)
    if (channel.isArchived || channel.kind !== 'server' || !channel.serverId) {
      throw Object.assign(new Error('Voice calls are only supported in server voice channels'), {
        status: 400,
        code: 'VOICE_CHANNEL_REQUIRED',
      })
    }
    if (channel.type !== 'voice') {
      throw Object.assign(new Error('Channel is not a voice channel'), {
        status: 400,
        code: 'VOICE_CHANNEL_REQUIRED',
      })
    }
    return channel
  }

  async issueCredentials(
    actor: ActorInput,
    channelId: string,
    options: ParticipantSelector = {},
  ): Promise<VoiceChannelCredentials> {
    this.assertConfigured()
    await this.requireVoiceChannel(actor, channelId)
    const userId = actorUserId(actor)
    const id = participantId(userId, options.clientId)
    const agoraChannelName = this.agoraChannelName(channelId)
    const uid = this.stableUid(`${channelId}:${id}:audio`)
    const screenUid = this.stableUid(`${channelId}:${id}:screen`)
    return {
      appId: this.appId,
      channelId,
      agoraChannelName,
      uid,
      screenUid,
      token: this.buildToken(agoraChannelName, uid),
      screenToken: this.buildToken(agoraChannelName, screenUid),
      expiresAt: this.tokenExpiry(),
    }
  }

  async renewCredentials(actor: ActorInput, channelId: string, options: ParticipantSelector = {}) {
    const state = await this.getState(actor, channelId)
    const userId = actorUserId(actor)
    const current = state.participants.find(
      (entry) => entry.id === participantId(userId, options.clientId),
    )
    if (!current) throw disconnected()
    const credentials = await this.issueCredentials(actor, channelId, {
      clientId: current.clientId,
    })
    return { credentials, state }
  }

  async join(actor: ActorInput, channelId: string, options: JoinOptions = {}) {
    const credentials = await this.issueCredentials(actor, channelId, options)
    const userId = actorUserId(actor)
    const user = await this.deps.userDao.findById(userId)
    if (!user) {
      throw Object.assign(new Error('User not found'), { status: 404 })
    }

    const id = participantId(userId, options.clientId)
    const now = new Date().toISOString()
    const redis = await this.redis()
    if (redis) {
      const fresh = this.buildParticipant(
        channelId,
        id,
        userId,
        credentials,
        user,
        options,
        null,
        now,
      )
      const result = await applyVoiceCommand(redis, channelId, credentials.agoraChannelName, {
        action: 'join',
        participant: fresh,
        muted: options.muted,
        deafened: options.deafened,
      })
      if (!result.active) throw disconnected()
      return {
        credentials,
        participant: result.active,
        state: this.serialize(result.session),
        joined: result.joined,
      }
    }
    this.cleanupStaleParticipants()
    const session = this.getOrCreateSession(channelId)
    for (const [candidateId, participant] of session.participants.entries()) {
      if (candidateId !== id && participant.userId === userId) {
        session.participants.delete(candidateId)
      }
    }
    const previous = session.participants.get(id) ?? null
    const participant = this.buildParticipant(
      channelId,
      id,
      userId,
      credentials,
      user,
      options,
      previous,
      now,
    )
    session.emptySince = null
    session.participants.set(id, participant)
    return { credentials, participant, state: this.serialize(session), joined: !previous }
  }

  private buildParticipant(
    channelId: string,
    id: string,
    userId: string,
    credentials: VoiceChannelCredentials,
    user: Awaited<ReturnType<UserDao['findById']>>,
    options: JoinOptions,
    previous: VoiceParticipant | null,
    now: string,
  ): VoiceParticipant {
    if (!user) {
      throw Object.assign(new Error('User not found'), { status: 404 })
    }
    return {
      id,
      channelId,
      userId,
      uid: credentials.uid,
      screenUid: credentials.screenUid,
      username: user.username,
      displayName: user.displayName,
      avatarUrl: resolveAvatarUrl(this.deps.mediaService, user.avatarUrl),
      isBot: user.isBot ?? false,
      isMuted: options.muted ?? previous?.isMuted ?? false,
      isDeafened: options.deafened ?? previous?.isDeafened ?? false,
      isSpeaking: previous?.isSpeaking ?? false,
      isScreenSharing: previous?.isScreenSharing ?? false,
      joinedAt: previous?.joinedAt ?? now,
      updatedAt: now,
      clientId: options.clientId ?? previous?.clientId ?? null,
    }
  }

  async leave(actor: ActorInput, channelId: string, options: ParticipantSelector = {}) {
    const userId = actorUserId(actor)
    await this.requireVoiceChannel(actor, channelId)
    const redis = await this.redis()
    if (redis) {
      const result = await applyVoiceCommand(redis, channelId, this.agoraChannelName(channelId), {
        action: 'leave',
        userId,
        id: options.clientId === undefined ? undefined : participantId(userId, options.clientId),
      })
      return {
        participant: result.active,
        state: this.serialize(result.session),
        left: !!result.active,
      }
    }
    this.cleanupStaleParticipants()
    const session = this.sessions.get(channelId)
    if (!session) return { participant: null, state: this.emptyState(channelId), left: false }
    const candidates = [...session.participants.entries()].filter(
      ([, participant]) => participant.userId === userId,
    )
    const selected =
      options.clientId !== undefined
        ? candidates.filter(([id]) => id === participantId(userId, options.clientId))
        : candidates
    for (const [id] of selected) {
      session.participants.delete(id)
    }
    if (session.participants.size === 0 && selected.length > 0) {
      session.emptySince = Date.now()
    }
    return {
      participant: selected[0]?.[1] ?? null,
      state: this.serialize(session),
      left: selected.length > 0,
    }
  }

  async updateParticipant(
    actor: ActorInput,
    channelId: string,
    patch: Partial<
      Pick<VoiceParticipant, 'isMuted' | 'isDeafened' | 'isSpeaking' | 'isScreenSharing'>
    >,
    options: ParticipantSelector = {},
  ) {
    const userId = actorUserId(actor)
    await this.requireVoiceChannel(actor, channelId)
    // Both HTTP and Socket.IO callers may supply explicitly undefined
    // fields. Preserve the previous value unless a boolean was supplied.
    const changes: Record<string, boolean> = {}
    for (const key of ['isMuted', 'isDeafened', 'isSpeaking', 'isScreenSharing'] as const) {
      const value = patch[key]
      if (typeof value === 'boolean') changes[key] = value
    }
    const redis = await this.redis()
    if (redis) {
      const result = await applyVoiceCommand(redis, channelId, this.agoraChannelName(channelId), {
        action: 'update',
        userId,
        id: options.clientId === undefined ? undefined : participantId(userId, options.clientId),
        changes,
      })
      if (!result.active) throw disconnected()
      return { participant: result.active, state: this.serialize(result.session) }
    }
    this.cleanupStaleParticipants()
    const session = this.sessions.get(channelId)
    if (!session) throw disconnected()
    const [id, current] = this.findCurrentMemoryParticipant(session, userId, options)
    const next = {
      ...current,
      ...changes,
      updatedAt: new Date().toISOString(),
    }
    session.participants.set(id, next)
    return { participant: next, state: this.serialize(session) }
  }

  private findCurrentMemoryParticipant(
    session: ChannelSession,
    userId: string,
    options: ParticipantSelector,
  ): [string, VoiceParticipant] {
    const candidates = [...session.participants.entries()].filter(
      ([, participant]) => participant.userId === userId,
    )
    const selected =
      options.clientId !== undefined
        ? candidates.find(([id]) => id === participantId(userId, options.clientId))
        : candidates.length === 1
          ? candidates[0]
          : null
    if (!selected) {
      throw disconnected()
    }
    return selected
  }

  async heartbeat(actor: ActorInput, channelId: string, options: ParticipantSelector = {}) {
    return this.updateParticipant(actor, channelId, {}, options)
  }

  async getState(actor: ActorInput, channelId: string) {
    await this.requireVoiceChannel(actor, channelId)
    const redis = await this.redis()
    if (redis)
      return this.serialize(
        (
          await applyVoiceCommand(redis, channelId, this.agoraChannelName(channelId), {
            action: 'read',
          })
        ).session,
      )

    this.cleanupStaleParticipants()
    const session = this.sessions.get(channelId)
    return session ? this.serialize(session) : this.emptyState(channelId)
  }

  cleanupStaleParticipants() {
    const now = Date.now()
    for (const session of this.sessions.values()) {
      for (const participant of session.participants.values()) {
        if (now - new Date(participant.updatedAt).getTime() > STALE_PARTICIPANT_MS) {
          this.deps.logger.info(
            {
              channelId: session.channelId,
              userId: participant.userId,
              participantId: participant.id,
            },
            'Voice participant timed out',
          )
          session.participants.delete(participant.id)
        }
      }
      if (session.participants.size === 0 && !session.emptySince) {
        session.emptySince = now
      }
      if (session.emptySince && now - session.emptySince > EMPTY_GRACE_MS) {
        this.sessions.delete(session.channelId)
      }
    }
  }

  emptyState(channelId: string): VoiceChannelState {
    return {
      channelId,
      agoraChannelName: this.agoraChannelName(channelId),
      participants: [],
      participantCount: 0,
      emptySince: null,
      graceEndsAt: null,
    }
  }
}

export function projectVoiceAvailable() {
  return Boolean(
    process.env.AGORA_APP_ID && process.env.AGORA_APP_CERTIFICATE && RtcTokenBuilder && RtcRole,
  )
}
export function projectVoiceIds(room: string, user: string) {
  const uid = (track: string) =>
    createHash('sha256')
      .update(room + ':' + user + ':' + track)
      .digest()
      .readUInt32BE(0) || 1
  return { uid: uid('audio'), screenUid: uid('screen') }
}
export function issueProjectVoice(room: string, user: string) {
  if (!projectVoiceAvailable()) throw Error('RTC unavailable')
  const appId = process.env.AGORA_APP_ID!
  const channel = 'shadow_' + room.replaceAll('-', '')
  const expires = Math.floor(Date.now() / 1000) + 120
  const { uid, screenUid } = projectVoiceIds(room, user)
  const token = (id: number) =>
    RtcTokenBuilder!.buildTokenWithUid(
      appId,
      process.env.AGORA_APP_CERTIFICATE!,
      channel,
      id,
      RtcRole!.PUBLISHER,
      expires,
    )
  return {
    appId,
    channel,
    uid,
    screenUid,
    token: token(uid),
    screenToken: token(screenUid),
    expires,
  }
}
