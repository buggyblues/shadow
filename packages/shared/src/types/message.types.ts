export interface Message {
  id: string
  content: string
  channelId: string
  authorId: string
  threadId: string | null
  replyToId: string | null
  isEdited: boolean
  isPinned: boolean
  createdAt: string
  updatedAt: string
  author?: {
    id: string
    username: string
    displayName: string
    avatarUrl: string | null
    isBot: boolean
  }
  attachments?: Attachment[]
  reactions?: ReactionGroup[]
  metadata?: MessageMetadata | null
}

export type MessageMentionKind =
  | 'user'
  | 'bot'
  | 'space_app'
  | 'channel'
  | 'server'
  | 'here'
  | 'everyone'

export interface MessageMentionRange {
  start: number
  end: number
}

export interface MessageMention {
  kind: MessageMentionKind
  /** Canonical target id. For users this is userId, for channels channelId, for servers serverId. */
  targetId: string
  /** Canonical text persisted in message content, e.g. <@userId>, <#channelId>. */
  token: string
  /** Optional display text selected or typed by the sender before canonicalization. */
  sourceToken?: string
  /** Human-readable label used by renderers. */
  label: string
  /** Optional source range in content. Clients may omit it; servers may recompute later. */
  range?: MessageMentionRange
  serverId?: string
  serverSlug?: string | null
  serverName?: string | null
  channelId?: string
  channelName?: string | null
  appId?: string
  appKey?: string
  appName?: string | null
  iconUrl?: string | null
  userId?: string
  username?: string | null
  displayName?: string | null
  avatarUrl?: string | null
  isBot?: boolean
  isPrivate?: boolean
}

export const MESSAGE_COPILOT_CONTEXT_METADATA_KEY = 'copilotContext' as const
export const MESSAGE_AGENT_CHAIN_METADATA_KEY = 'agentChain' as const

export interface MessageCopilotContext {
  kind: 'space_app_copilot'
  /** Space App installation id when the current surface is an installed Space App. */
  spaceAppId?: string | null
  /** Catalog app id when available. */
  appId?: string | null
  /** Stable app key from the app route, e.g. kanban. */
  appKey: string
  appName?: string | null
  serverId?: string | null
  serverSlug?: string | null
  /** Channel currently opened in the Copilot panel. */
  channelId?: string | null
  channelKind?: string | null
}

function isBoundedMetadataString(value: unknown, maxLength: number, required = false) {
  if (typeof value !== 'string') return !required && value == null
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= maxLength
}

export function isMessageCopilotContext(value: unknown): value is MessageCopilotContext {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    record.kind === 'space_app_copilot' &&
    isBoundedMetadataString(record.appKey, 120, true) &&
    isBoundedMetadataString(record.spaceAppId, 160) &&
    isBoundedMetadataString(record.appId, 160) &&
    isBoundedMetadataString(record.appName, 160) &&
    isBoundedMetadataString(record.serverId, 160) &&
    isBoundedMetadataString(record.serverSlug, 160) &&
    isBoundedMetadataString(record.channelId, 160) &&
    isBoundedMetadataString(record.channelKind, 40)
  )
}

export function buildMessageCopilotContextMetadata(
  context: MessageCopilotContext | null | undefined,
): { copilotContext: MessageCopilotContext } | undefined {
  return context && isMessageCopilotContext(context) ? { copilotContext: context } : undefined
}

export interface MessageAgentChainMetadata {
  /** Logical runtime agent id that produced the current message. */
  agentId: string
  /** Number of runtime hops from the original trigger to this message. */
  depth: number
  /** Bot/user ids that have participated in the chain so far. */
  participants: string[]
  /** Runtime start timestamp, usually Date.now(), or an ISO timestamp. */
  startedAt?: number | string
  /** Message id that started the chain. */
  rootMessageId?: string
}

export function isMessageAgentChainMetadata(value: unknown): value is MessageAgentChainMetadata {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  const startedAt = record.startedAt
  return (
    isBoundedMetadataString(record.agentId, 160, true) &&
    typeof record.depth === 'number' &&
    Number.isInteger(record.depth) &&
    record.depth >= 0 &&
    record.depth <= 100 &&
    Array.isArray(record.participants) &&
    record.participants.length <= 100 &&
    record.participants.every((participant) => isBoundedMetadataString(participant, 160, true)) &&
    (startedAt == null ||
      (typeof startedAt === 'number' && Number.isInteger(startedAt) && startedAt >= 0) ||
      isBoundedMetadataString(startedAt, 64, true)) &&
    isBoundedMetadataString(record.rootMessageId, 160)
  )
}

export function buildMessageAgentChainMetadata(
  agentChain: MessageAgentChainMetadata | null | undefined,
): { agentChain: MessageAgentChainMetadata } | undefined {
  return agentChain && isMessageAgentChainMetadata(agentChain) ? { agentChain } : undefined
}

export interface MessageMetadata {
  /** Runtime trace metadata for agent-to-agent or task-triggered messages. */
  agentChain?: MessageAgentChainMetadata
  mentions?: MessageMention[]
  copilotContext?: MessageCopilotContext
  interactive?: Record<string, unknown>
  interactiveResponse?: Record<string, unknown>
  interactiveState?: Record<string, unknown>
  ccConnectDelivery?: Record<string, unknown>
  shadowDelivery?: Record<string, unknown>
  custom?: Record<string, unknown>
  /** Unified card protocol. New card-like message surfaces must use this field. */
  cards?: MessageCard[]
  [key: string]: unknown
}

export type MessageCardStatus =
  | 'queued'
  | 'claimed'
  | 'running'
  | 'completed'
  | 'failed'
  | 'canceled'
  | 'transferred'

export interface MessageCardSource {
  kind: 'user' | 'pat' | 'oauth' | 'bot' | 'system' | 'space_app'
  id?: string
  label?: string
  userId?: string
  agentId?: string
  appId?: string
  appKey?: string
  appName?: string | null
  iconUrl?: string | null
  serverId?: string
  channelId?: string
  command?: string
  resource?: {
    kind: string
    id: string
    label?: string
    url?: string
    [key: string]: unknown
  }
  [key: string]: unknown
}

export interface MessageCardApp {
  id?: string
  appId?: string
  appKey?: string
  name?: string | null
  label?: string | null
  iconUrl?: string | null
  logoUrl?: string | null
  avatarUrl?: string | null
  imageUrl?: string | null
  url?: string | null
  [key: string]: unknown
}

export type GenericMessageCard = {
  id?: string
  kind: string
  version?: number
  title?: string
  data?: Record<string, unknown>
  [key: string]: unknown
}

export interface SpaceAppMessageCard {
  id?: string
  kind: 'space_app'
  version?: number
  appKey: string
  title: string
  description?: string
  label?: string
  action?: {
    mode: 'open_space_app'
    path?: string
  }
  data?: Record<string, unknown>
  [key: string]: unknown
}

export interface PollMessageCard {
  id: string
  kind: 'poll'
  version: number
  pollId: string
  title: string
  allowMultiselect?: boolean
  expiresAt?: string
  status?: 'active' | 'ended'
  data?: Record<string, unknown>
  [key: string]: unknown
}

export interface MessageReferenceCard {
  id?: string
  kind: 'message_reference'
  version?: number
  title: string
  description?: string
  label?: string
  target: {
    serverId?: string | null
    serverSlug?: string | null
    channelId: string
    messageId: string
    kind?: 'channel_message'
  }
  source?: MessageCardSource
  data?: Record<string, unknown>
  [key: string]: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function isMessageReferenceCard(card: MessageCard): card is MessageReferenceCard {
  return (
    card?.kind === 'message_reference' &&
    typeof card.title === 'string' &&
    isRecord(card.target) &&
    (card.target.kind === undefined || card.target.kind === 'channel_message') &&
    typeof card.target.channelId === 'string' &&
    typeof card.target.messageId === 'string'
  )
}

export type MessageCard =
  | SpaceAppMessageCard
  | PollMessageCard
  | MessageReferenceCard
  | CommerceProductCard
  | PaidFileCard
  | OAuthLinkCard
  | GenericMessageCard

export interface CommerceOfferCardInput {
  id?: string
  kind: 'offer'
  offerId: string
}

export type CommerceMessageCard = CommerceProductCard | CommerceOfferCardInput

export interface CommerceProductCard {
  id: string
  kind: 'offer' | 'product'
  offerId?: string
  shopId: string
  shopScope: { kind: 'server' | 'user'; id: string }
  productId: string
  skuId?: string
  snapshot: {
    name: string
    summary?: string | null
    imageUrl?: string | null
    shopName?: string | null
    deliveryPromise?: string | null
    price: number
    currency: string
    productType: 'physical' | 'entitlement'
    billingMode?: 'one_time' | 'fixed_duration' | 'subscription'
    durationSeconds?: number | null
    resourceType?: string
    resourceId?: string
    capability?: string
  }
  purchase: { mode: 'direct' | 'select_sku' | 'open_detail' }
}

export interface PaidFileCard {
  id: string
  kind: 'paid_file'
  fileId: string
  entitlementId?: string | null
  deliverableId?: string
  snapshot: {
    name: string
    summary?: string | null
    mime?: string | null
    sizeBytes?: number | null
    previewUrl?: string | null
  }
  action: { mode: 'open_paid_file' }
}

export interface OAuthLinkCard {
  id: string
  kind: 'oauth_link'
  appId: string
  clientId?: string | null
  title: string
  description?: string | null
  iconUrl?: string | null
  meta?: {
    appName?: string | null
    avatarUrl?: string | null
    iconUrl?: string | null
    coverUrl?: string | null
    homepageUrl?: string | null
    origin?: string | null
  }
  url: string
  embedUrl?: string | null
  fallbackUrl?: string | null
  scopes?: string[]
  action: { mode: 'open_iframe' | 'open_external' }
}

function isMetadataRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function isCommerceMessageCard(card: unknown): card is CommerceProductCard {
  if (!isMetadataRecord(card)) return false
  const kind = card.kind
  return (
    (kind === 'offer' || kind === 'product') &&
    typeof card.id === 'string' &&
    typeof card.productId === 'string' &&
    typeof card.shopId === 'string' &&
    isMetadataRecord(card.snapshot) &&
    isMetadataRecord(card.purchase)
  )
}

export function isPaidFileMessageCard(card: unknown): card is PaidFileCard {
  return (
    isMetadataRecord(card) &&
    card.kind === 'paid_file' &&
    typeof card.id === 'string' &&
    typeof card.fileId === 'string' &&
    isMetadataRecord(card.snapshot)
  )
}

export function isOAuthLinkMessageCard(card: unknown): card is OAuthLinkCard {
  return (
    isMetadataRecord(card) &&
    card.kind === 'oauth_link' &&
    typeof card.id === 'string' &&
    typeof card.appId === 'string' &&
    typeof card.title === 'string' &&
    typeof card.url === 'string' &&
    isMetadataRecord(card.action)
  )
}

export function isPollMessageCard(card: unknown): card is PollMessageCard {
  return (
    isMetadataRecord(card) &&
    card.kind === 'poll' &&
    typeof card.id === 'string' &&
    typeof card.pollId === 'string' &&
    typeof card.title === 'string'
  )
}

export function getPollMessageCards(
  metadata: Pick<MessageMetadata, 'cards'> | null | undefined,
): PollMessageCard[] {
  return Array.isArray(metadata?.cards) ? metadata.cards.filter(isPollMessageCard) : []
}

export interface PollOptionSummary {
  id: string
  answerId: number
  text: string
  emoji?: string | null
  voteCount: number
  votedByViewer: boolean
}

export interface MessagePollSummary {
  id: string
  messageId: string
  channelId: string
  serverId?: string | null
  creatorId: string
  question: string
  allowMultiselect: boolean
  status: 'active' | 'ended'
  layoutType: number
  expiresAt: string
  finalizedAt?: string | null
  isExpired: boolean
  isFinalized: boolean
  totalVotes: number
  viewerOptionIds: string[]
  viewerAnswerIds: number[]
  viewerCanEnd?: boolean
  options: PollOptionSummary[]
  createdAt: string
  updatedAt: string
}

export interface PollVoterSummary {
  id: string
  username: string
  displayName: string | null
  avatarUrl: string | null
  votedAt: string
}

export interface PollVotersPage {
  voters: PollVoterSummary[]
  hasMore: boolean
  nextCursor?: string | null
}

export function getCommerceMessageCards(
  metadata: Pick<MessageMetadata, 'cards'> | null | undefined,
): CommerceProductCard[] {
  return Array.isArray(metadata?.cards) ? metadata.cards.filter(isCommerceMessageCard) : []
}

export function getPaidFileMessageCards(
  metadata: Pick<MessageMetadata, 'cards'> | null | undefined,
): PaidFileCard[] {
  return Array.isArray(metadata?.cards) ? metadata.cards.filter(isPaidFileMessageCard) : []
}

export function getOAuthLinkMessageCards(
  metadata: Pick<MessageMetadata, 'cards'> | null | undefined,
): OAuthLinkCard[] {
  return Array.isArray(metadata?.cards) ? metadata.cards.filter(isOAuthLinkMessageCard) : []
}

export type MentionSuggestionTrigger = '@' | '#'

export interface MentionSuggestion {
  id: string
  kind: MessageMentionKind
  targetId: string
  token: string
  label: string
  description?: string | null
  serverId?: string
  serverSlug?: string | null
  serverName?: string | null
  channelId?: string
  channelName?: string | null
  appId?: string
  appKey?: string
  appName?: string | null
  iconUrl?: string | null
  userId?: string
  username?: string | null
  displayName?: string | null
  avatarUrl?: string | null
  isBot?: boolean
  isPrivate?: boolean
}

export interface Attachment {
  id: string
  messageId: string
  filename: string
  url: string
  contentType: string
  size: number
  width: number | null
  height: number | null
  workspaceNodeId?: string | null
  kind?: 'file' | 'image' | 'voice'
  durationMs?: number | null
  audioCodec?: string | null
  audioContainer?: string | null
  waveformPeaks?: number[] | null
  waveformVersion?: number | null
  transcript?: {
    id: string
    status: 'pending' | 'processing' | 'ready' | 'failed'
    text: string | null
    language: string | null
    source: 'client' | 'server' | 'runtime'
    provider?: string | null
    confidence?: number | null
    errorCode?: string | null
    updatedAt?: string
  } | null
  playback?: {
    played: boolean
    completed: boolean
    lastPositionMs: number
    playedCount?: number
  } | null
  createdAt: string
}

export interface ReactionGroup {
  emoji: string
  count: number
  userIds: string[]
}

export interface Thread {
  id: string
  name: string
  channelId: string
  parentMessageId: string
  creatorId: string
  isArchived: boolean
  createdAt: string
  updatedAt: string
}

export interface SendMessageRequest {
  content: string
  threadId?: string
  replyToId?: string
  mentions?: MessageMention[]
  metadata?: MessageMetadata
}

export interface UpdateMessageRequest {
  content: string
}

export type NotificationType = 'mention' | 'reply' | 'dm' | 'system'

export interface Notification {
  id: string
  userId: string
  type: NotificationType
  title: string
  body: string | null
  referenceId: string | null
  referenceType: string | null
  isRead: boolean
  createdAt: string
}
