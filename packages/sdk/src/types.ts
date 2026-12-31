// ─── Shadow SDK Types ───────────────────────────────────────────────────────

import type {
  MentionSuggestion as SharedMentionSuggestion,
  MentionSuggestionTrigger as SharedMentionSuggestionTrigger,
  MessageCard as SharedMessageCard,
  MessageCardApp as SharedMessageCardApp,
  MessageCardSource as SharedMessageCardSource,
  MessageCardStatus as SharedMessageCardStatus,
  MessageCopilotContext as SharedMessageCopilotContext,
  MessageMention as SharedMessageMention,
  MessagePollSummary as SharedMessagePollSummary,
  OAuthLinkCard as SharedOAuthLinkCard,
  PaidFileCard as SharedPaidFileCard,
  PollVotersPage as SharedPollVotersPage,
  PresenceChangePayload as SharedPresenceChangePayload,
  PresenceSnapshotPayload as SharedPresenceSnapshotPayload,
  ShadowWidgetDefinition as SharedShadowWidgetDefinition,
} from '@shadowob/shared'

// ─── Unified API Response Types ────────────────────────────────────────────

/** Standard success response shape */
export interface ApiSuccess<T = unknown> {
  ok: true
  data: T
}

/** Structured error codes used across the Shadow API */
export type ApiErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'INVALID_TOKEN'
  | 'TOKEN_EXPIRED'
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'CONFLICT'
  | 'VALIDATION_ERROR'
  | 'MISSING_FIELD'
  | 'INVALID_INPUT'
  | 'INTERNAL_ERROR'
  | 'SERVICE_UNAVAILABLE'
  | 'EXTERNAL_SERVICE_ERROR'
  | string

/** Standard error response shape */
export interface ApiError {
  ok: false
  error: string | { code: ApiErrorCode; message: string }
  code?: ApiErrorCode
  requiredAmount?: number
  balance?: number
  shortfall?: number
  nextAction?: string
  params?: Record<string, unknown>
}

/** Union type for all API responses */
export type ApiResponse<T = unknown> = ApiSuccess<T> | ApiError

// ─── Domain Types ─────────────────────────────────────────────────────────

export interface ShadowMessagePage {
  messages: ShadowMessage[]
  nextOffset: number | null
}

/** Message returned by the Shadow REST API and Socket.IO broadcasts */
export interface ShadowMessage {
  id: string
  content: string
  channelId: string
  authorId: string
  threadId?: string | null
  replyToId?: string | null
  isPinned?: boolean
  createdAt: string
  updatedAt: string
  author?: {
    id: string
    username: string
    displayName?: string | null
    avatarUrl?: string | null
    isBot?: boolean
  }
  attachments?: ShadowAttachment[]
  metadata?: ShadowMessageMetadata | null
}

export interface ShadowInteractiveButtonItem {
  id: string
  label: string
  style?: 'primary' | 'secondary' | 'destructive'
  value?: string
}

export interface ShadowInteractiveSelectItem {
  id: string
  label: string
  value: string
}

export interface ShadowInteractiveFormField {
  id: string
  kind: 'text' | 'textarea' | 'number' | 'checkbox' | 'select'
  label: string
  placeholder?: string
  defaultValue?: string
  required?: boolean
  options?: ShadowInteractiveSelectItem[]
  maxLength?: number
  min?: number
  max?: number
}

export interface ShadowInteractiveBlock {
  id: string
  kind: 'buttons' | 'select' | 'form' | 'approval'
  prompt?: string
  buttons?: ShadowInteractiveButtonItem[]
  options?: ShadowInteractiveSelectItem[]
  fields?: ShadowInteractiveFormField[]
  submitLabel?: string
  responsePrompt?: string
  approvalCommentLabel?: string
  oneShot?: boolean
}

export interface ShadowInteractiveResponse {
  blockId: string
  sourceMessageId: string
  actionId: string
  value: string
  values?: Record<string, string>
  submissionId?: string
  responseMessageId?: string | null
  submittedAt?: string
}

export interface ShadowInteractiveState {
  sourceMessageId: string
  blockId: string
  submitted: boolean
  response?: ShadowInteractiveResponse
}

export interface ShadowInteractiveActionInput {
  blockId: string
  actionId: string
  value?: string
  label?: string
  values?: Record<string, string>
}

export interface ShadowInteractiveSubmissionPending {
  ok: true
  pending: true
  interactiveState?: ShadowInteractiveState
}

export type ShadowInteractiveActionResult = ShadowMessage | ShadowInteractiveSubmissionPending

export interface ShadowMessageAgentChainMetadata {
  agentId: string
  depth: number
  participants: string[]
  startedAt?: number | string
  rootMessageId?: string
}

export interface ShadowMessageMetadata {
  agentChain?: ShadowMessageAgentChainMetadata
  mentions?: ShadowMessageMention[]
  copilotContext?: ShadowMessageCopilotContext
  interactive?: ShadowInteractiveBlock
  interactiveResponse?: ShadowInteractiveResponse
  interactiveState?: ShadowInteractiveState
  /** Unified card protocol for all card-like message surfaces. */
  cards?: ShadowMessageCard[]
  [key: string]: unknown
}

export interface ShadowCommerceOfferCardInput {
  skuId?: string
  kind: 'offer'
  offerId: string
}

export type ShadowMessageMention = SharedMessageMention
export type ShadowMessageCopilotContext = SharedMessageCopilotContext
export type ShadowMessageCard = SharedMessageCard
export type ShadowMessageCardApp = SharedMessageCardApp
export type ShadowMessageCardSource = SharedMessageCardSource
export type ShadowMessageCardStatus = SharedMessageCardStatus
export type ShadowOAuthLinkCard = SharedOAuthLinkCard
export type ShadowPaidFileCard = SharedPaidFileCard
export type ShadowMessagePollSummary = SharedMessagePollSummary
export type ShadowPollVotersPage = SharedPollVotersPage
export type ShadowMentionSuggestion = SharedMentionSuggestion
export type ShadowMentionSuggestionTrigger = SharedMentionSuggestionTrigger

export interface ShadowCreatePollInput {
  question: string
  answers: Array<string | { text: string; emoji?: string }>
  allowMultiselect?: boolean
  durationHours?: number
  layoutType?: 1
}

export interface ShadowPollVoteInput {
  optionIds?: string[]
  answerIds?: number[]
}

export interface ShadowAttachment {
  id: string
  filename: string
  url: string
  contentType: string
  size: number
  width?: number | null
  height?: number | null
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
}

export type ShadowContentFeedKind = 'image' | 'html' | 'pdf' | 'file' | 'voice' | 'card'
export type ShadowContentSubscriptionStatus = 'active' | 'paused'
export type ShadowContentDigestMode = 'realtime' | 'daily' | 'none'
export type ShadowContentFeedEventState = 'seen' | 'opened' | 'saved' | 'hidden' | 'dismissed'
export type ShadowContentFeedReadState =
  | 'unread'
  | 'seen'
  | 'opened'
  | 'saved'
  | 'hidden'
  | 'dismissed'

export interface ShadowContentSubscription {
  id: string
  userId: string
  channelId: string
  serverId: string
  status: ShadowContentSubscriptionStatus
  includeKinds: ShadowContentFeedKind[]
  excludeMimeTypes: string[]
  minAttachmentSize: number | null
  maxAttachmentSize: number | null
  pushEnabled: boolean
  digestMode: ShadowContentDigestMode
  lastReadAt: string | null
  createdAt: string
  updatedAt: string
  isDefault?: boolean
  isCustomRule?: boolean
  channel?: {
    id: string
    name: string
    type: string
    isPrivate?: boolean
    serverId: string | null
    lastMessageAt?: string | null
  }
  server?: {
    id: string
    name: string
    slug?: string | null
    iconUrl?: string | null
  }
}

export interface ShadowContentSubscriptionPreferences {
  id: string
  userId: string
  includeKinds: ShadowContentFeedKind[]
  pushEnabled: boolean
  digestMode: ShadowContentDigestMode
  createdAt: string
  updatedAt: string
  isDefault?: boolean
}

export interface ShadowContentFeedItem {
  id: string
  messageId: string
  channelId: string
  serverId: string
  authorId: string
  title: string
  summary: string | null
  contentKinds: ShadowContentFeedKind[]
  primaryAttachmentId: string | null
  primaryAttachmentContentType: string | null
  primaryAttachmentSize: number | null
  primaryAttachmentDurationMs?: number | null
  attachmentIds: string[]
  cardRefs: Record<string, unknown>[]
  score: number
  publishedAt: string
  createdAt: string
  updatedAt: string
  readState: ShadowContentFeedReadState
  event: {
    state: ShadowContentFeedEventState
    lastPosition?: Record<string, unknown> | null
    updatedAt: string
  } | null
  channel: {
    id: string
    name: string
    type: string
    serverId: string | null
  }
  server: {
    id: string
    name: string
    slug?: string | null
    iconUrl?: string | null
  }
  author: {
    id: string
    username: string
    displayName?: string | null
    avatarUrl?: string | null
    isBot?: boolean
  }
  interactions?: {
    likeCount: number
    viewerLiked: boolean
    commentCount: number
    viewerSaved: boolean
  }
}

export interface ShadowContentFeedPage {
  items: ShadowContentFeedItem[]
  hasMore: boolean
  nextCursor: string | null
}

export interface ShadowSignedMediaUrl {
  url: string
  expiresAt: string
}

export type ShadowMediaVariant = 'avatar' | 'preview' | 'banner'

export type ShadowSpaceAppAction = 'read' | 'write' | 'manage' | 'delete' | 'generate'
export type ShadowSpaceAppDataClass =
  | 'public'
  | 'server-private'
  | 'channel-private'
  | 'financial'
  | 'secret'
  | 'cloud-secret'
export type ShadowSpaceAppApprovalMode = 'none' | 'first_time' | 'every_time' | 'policy'

export interface ShadowSpaceAppCommand {
  name: string
  title?: string
  description?: string
  help?: {
    summary?: string
    usage?: string
    details?: string
    examples?: readonly {
      title?: string
      command?: string
      input?: unknown
    }[]
    schemaRef?: string
  }
  ingress: {
    path: string
    auth?: 'shadow-command-jwt'
  }
  method?: 'POST'
  input?: 'json' | 'multipart'
  inputSchema?: Record<string, unknown>
  permission: string
  action: ShadowSpaceAppAction
  dataClass: ShadowSpaceAppDataClass
  approvalMode?: ShadowSpaceAppApprovalMode
  binary?: {
    supported?: boolean
    field?: string
    maxBytes?: number
    contentTypes?: readonly string[]
  }
}

export interface ShadowSpaceAppRealtimeSpec {
  transports?: readonly ('sse' | 'websocket')[]
  subscribe?: {
    events?: readonly string[]
    help?: string
  }
  publish?: {
    command?: string
    events?: readonly string[]
    help?: string
  }
  stateSync?: {
    model?: 'snapshot-patch' | 'frame-sync' | 'lockstep'
    authority?: 'server' | 'client'
    tickRate?: number
    help?: string
  }
}

export interface ShadowSpaceAppMarketplaceMetadata {
  tagline?: string
  summary?: string
  categories?: readonly string[]
  supportedLanguages?: readonly string[]
  coverImageUrl?: string
  gallery?: readonly {
    url: string
    type?: 'image' | 'video'
    alt?: string
  }[]
  links?: readonly {
    label: string
    url: string
    type?: 'website' | 'support' | 'docs' | 'terms' | 'privacy' | 'dashboard' | 'premium'
  }[]
  publisher?: {
    name?: string
    websiteUrl?: string
  }
}

export interface ShadowSpaceAppMarketplaceI18nMetadata {
  tagline?: string
  summary?: string
  categories?: readonly string[]
  supportedLanguages?: readonly string[]
  gallery?: readonly {
    alt?: string
  }[]
  links?: readonly {
    label?: string
  }[]
  publisher?: {
    name?: string
  }
}

export interface ShadowSpaceAppManifestI18nEntry {
  name?: string
  description?: string
  marketplace?: ShadowSpaceAppMarketplaceI18nMetadata
  help?: {
    overview?: string
    usage?: string
    details?: string
    commandIndex?: string
  }
}

export interface ShadowSpaceAppManifest {
  schemaVersion: 'shadow.space-app/1'
  appKey: string
  name: string
  description?: string
  version?: string
  updatedAt?: string
  iconUrl: string
  marketplace?: ShadowSpaceAppMarketplaceMetadata
  i18n?: Record<string, ShadowSpaceAppManifestI18nEntry>
  iframe?: {
    entry: string
    allowedOrigins: readonly string[]
  }
  api: {
    baseUrl: string
    auth?: { type: 'oauth2-bearer' }
  }
  access?: {
    defaultPermissions?: string[]
    defaultApprovalMode?: ShadowSpaceAppApprovalMode
  }
  commands: readonly ShadowSpaceAppCommand[]
  skills?: readonly {
    name: string
    description: string
    commandHints?: readonly string[]
  }[]
  events?: readonly string[]
  widgets?: readonly SharedShadowWidgetDefinition[]
  help?: {
    overview?: string
    usage?: string
    details?: string
    commandIndex?: string
  }
  realtime?: ShadowSpaceAppRealtimeSpec
  binary?: {
    supported: boolean
    maxBytes?: number
    contentTypes?: readonly string[]
  }
  mobile?: ShadowSpaceAppMobileConfig
}

export type ShadowSpaceAppMobileNavigationMode = 'compat' | 'immersive'

export interface ShadowSpaceAppMobileNavigationCapsule {
  backgroundColor?: string
  foregroundColor?: string
  borderColor?: string
}

export interface ShadowSpaceAppMobileNavigationConfig {
  mode?: ShadowSpaceAppMobileNavigationMode
  capsule?: ShadowSpaceAppMobileNavigationCapsule
}

export interface ShadowSpaceAppMobileConfig {
  navigation?: ShadowSpaceAppMobileNavigationConfig
}

export interface ShadowSpaceAppInstallation {
  id: string
  serverId: string
  appKey: string
  name: string
  description?: string | null
  iconUrl?: string | null
  manifestUrl?: string | null
  manifest: ShadowSpaceAppManifest
  manifestVersion?: string | null
  manifestUpdatedAt?: string | null
  manifestFetchedAt?: string | null
  iframeEntry?: string | null
  allowedOrigins: string[]
  apiBaseUrl: string
  defaultPermissions: string[]
  defaultApprovalMode: ShadowSpaceAppApprovalMode
  status: string
  installedByUserId: string
  createdAt: string
  updatedAt: string
}

export interface ShadowSpaceAppSummary {
  id: string
  serverId: string
  appKey: string
  name: string
  iconUrl?: string | null
  status: string
}

export interface ShadowSpaceAppDiscovery {
  manifest: ShadowSpaceAppManifest
  installed: ShadowSpaceAppInstallation | null
  permissions: Array<{
    name: string
    title: string
    description?: string | null
    permission: string
    action: ShadowSpaceAppAction
    dataClass: ShadowSpaceAppDataClass
    approvalMode: ShadowSpaceAppApprovalMode
  }>
}

export interface ShadowSpaceAppCommandApproval {
  appKey: string
  appName: string
  commandName: string
  commandTitle: string
  commandDescription?: string | null
  permission: string
  action: ShadowSpaceAppAction
  dataClass: ShadowSpaceAppDataClass
  actorKind: string
  subjectKind: 'user' | 'bot'
  botId?: string | null
  approvalMode: ShadowSpaceAppApprovalMode
  reason: 'not_default' | 'first_time' | 'every_time' | 'restricted' | 'policy'
}

export interface ShadowSpaceAppCommandConsent {
  id: string
  spaceAppId: string
  appKey: string
  command: string
  permission: string
  subjectKind: 'user' | 'bot'
  subjectUserId?: string | null
  botId?: string | null
  expiresAt?: string | null
}

export interface ShadowSpaceAppCatalogEntry {
  id: string
  appKey: string
  name: string
  description?: string | null
  iconUrl?: string | null
  manifestUrl?: string | null
  manifest: ShadowSpaceAppManifest
  status: string
  tagline?: string | null
  summary?: string | null
  categories?: string[]
  supportedLanguages?: string[]
  coverImageUrl?: string | null
  gallery?: Array<{ url: string; type: 'image' | 'video'; alt: string | null }>
  links?: Array<{ label: string; url: string; type: string }>
  publisher?: { name: string | null; websiteUrl: string | null } | null
  commandCount?: number
  skillCount?: number
  serverCount?: number
  installed?: ShadowSpaceAppInstallation | null
  permissions?: ShadowSpaceAppDiscovery['permissions']
  createdAt: string
  updatedAt: string
}

export interface ShadowSpaceAppDirectoryResponse {
  apps: ShadowSpaceAppCatalogEntry[]
  total: number
  hasMore: boolean
}

export interface ShadowSpaceAppLaunchContext {
  serverId: string
  spaceAppId: string
  appKey: string
  iframeEntry: string | null
  allowedOrigins: string[]
  mobile?: ShadowSpaceAppMobileConfig
  launchToken: string
  eventStreamPath: string
  expiresIn: number
}

export interface ShadowSpaceAppSkillDocument {
  appKey: string
  markdown: string
  skills: Array<{
    name: string
    description: string
    commandHints?: string[]
  }>
}

export interface ShadowSpaceAppActorProfile {
  id?: string | null
  username?: string | null
  displayName?: string | null
  avatarUrl?: string | null
}

export interface ShadowSpaceAppBotContext {
  botId: string
  userId: string
  username?: string | null
  displayName?: string | null
  description?: string | null
  avatarUrl?: string | null
  ownerId?: string | null
  status?: string | null
  botStatus?: string | null
}

export interface ShadowSpaceAppResourceContext {
  bots?: ShadowSpaceAppBotContext[]
}

export interface ShadowSpaceAppTokenIntrospection {
  active: boolean
  token_type?: 'Bearer'
  iss?: string
  aud?: string
  sub?: string
  scope?: string
  client_id?: string
  exp?: number
  iat?: number
  shadow?: {
    protocol: 'shadow.space-app/1'
    serverId: string
    spaceAppId: string
    appKey: string
    command?: string
    actor: {
      kind?: string
      userId?: string | null
      botId?: string | null
      ownerId?: string | null
      profile?: ShadowSpaceAppActorProfile | null
    }
    channelId?: string | null
    resources?: ShadowSpaceAppResourceContext | null
    permission?: string
    action?: string
    dataClass?: string
  }
}

export interface ShadowChannelLastMessagePreview {
  id: string
  content: string
  createdAt: string
  attachmentCount: number
  attachmentPreviews?: ShadowChannelAttachmentPreview[]
  author: Pick<ShadowUser, 'id' | 'username' | 'displayName'> | null
}

export interface ShadowChannelAttachmentPreview {
  id: string
  filename: string
  contentType: string
  kind: 'file' | 'image' | 'voice'
}

export interface ShadowChannelMemberPreview {
  id: string
  username: string
  displayName: string | null
  avatarUrl: string | null
  status: string | null
  lastSpokeAt: string | null
}

export interface ShadowChannel {
  id: string
  name: string
  type: string
  kind: 'server' | 'dm'
  serverId: string | null
  description?: string | null
  lastMessageAt?: string | null
  lastMessagePreview?: ShadowChannelLastMessagePreview | null
  memberPreviews?: ShadowChannelMemberPreview[]
  position?: number
  isPrivate?: boolean
  isMember?: boolean
  otherUser?: ShadowUser | null
}

export type ShadowChannelJoinRequestStatus = 'pending' | 'approved' | 'rejected'

export interface ShadowChannelAccess {
  channel: ShadowChannel
  isServerMember: boolean
  isChannelMember: boolean
  canManage: boolean
  canAccess: boolean
  requiresApproval: boolean
  joinRequestStatus: ShadowChannelJoinRequestStatus | null
  joinRequestId: string | null
}

export interface ShadowChannelJoinRequestResult {
  ok: boolean
  status: ShadowChannelJoinRequestStatus
  requestId?: string
}

export interface ShadowVoiceParticipant {
  id: string
  channelId: string
  userId: string
  uid: number
  screenUid: number
  username: string
  displayName: string | null
  avatarUrl: string | null
  isBot: boolean
  isMuted: boolean
  isDeafened: boolean
  isSpeaking: boolean
  isScreenSharing: boolean
  joinedAt: string
  updatedAt: string
  clientId: string | null
}

export interface ShadowVoiceCredentials {
  appId: string
  channelId: string
  agoraChannelName: string
  uid: number
  screenUid: number
  token: string | null
  screenToken: string | null
  expiresAt: string | null
}

export interface ShadowVoiceState {
  channelId: string
  agoraChannelName: string
  participants: ShadowVoiceParticipant[]
  participantCount: number
  emptySince: string | null
  graceEndsAt: string | null
}

export interface ShadowVoiceJoinResult {
  credentials: ShadowVoiceCredentials
  participant: ShadowVoiceParticipant
  state: ShadowVoiceState
}

export interface ShadowVoiceLeaveResult {
  participant: ShadowVoiceParticipant | null
  state: ShadowVoiceState
  left?: boolean
}

export interface ShadowVoiceRenewResult {
  credentials: ShadowVoiceCredentials
  state: ShadowVoiceState
}

export type ShadowServerJoinRequestStatus = 'pending' | 'approved' | 'rejected'

export interface ShadowServerAccess {
  server: ShadowServer
  isMember: boolean
  canManage: boolean
  canAccess: boolean
  requiresApproval: boolean
  joinRequestStatus: ShadowServerJoinRequestStatus | null
  joinRequestId: string | null
}

export interface ShadowServerJoinRequestResult {
  ok: boolean
  status: ShadowServerJoinRequestStatus
  requestId?: string
}

export type ShadowServerWallpaperType = 'image' | 'html'

export interface ShadowServerDesktopLayoutWorkspaceItem {
  id: string
  kind: 'workspace-node'
  workspaceNodeId: string
  x: number
  y: number
  source?: 'workspace-root' | 'pinned'
  hidden?: boolean
}

export interface ShadowServerDesktopLayoutBuiltinAppItem {
  id: string
  kind: 'builtin-app'
  builtinKey: string
  title: string
  x: number
  y: number
  hidden?: boolean
}

export interface ShadowServerDesktopLayoutSpaceAppItem {
  id: string
  kind: 'space-app'
  appKey: string
  appId?: string
  title: string
  iconUrl?: string | null
  x: number
  y: number
  hidden?: boolean
}

export type ShadowServerDesktopLayoutItem =
  | ShadowServerDesktopLayoutWorkspaceItem
  | ShadowServerDesktopLayoutBuiltinAppItem
  | ShadowServerDesktopLayoutSpaceAppItem

export interface ShadowServerDesktopStickyNoteWidget {
  id: string
  kind: 'sticky-note'
  x: number
  y: number
  zIndex?: number
  widthCells: number
  heightCells: number
  rotation?: number
  content: string
  updatedAt?: string
}

export interface ShadowServerDesktopChatInputWidget {
  id: string
  kind: 'chat-input'
  x: number
  y: number
  zIndex?: number
  widthCells: number
  heightCells: number
  rotation?: number
  defaultBotId?: string | null
  placeholder?: string
  completionItems?: string[]
  updatedAt?: string
}

export type ShadowServerDesktopTypewriterWidgetFontFamily =
  | 'system'
  | 'serif'
  | 'mono'
  | 'handwriting'
export type ShadowServerDesktopTypewriterWidgetTextShadow = 'none' | 'soft' | 'glow' | 'strong'

export interface ShadowServerDesktopTypewriterWidget {
  id: string
  kind: 'typewriter'
  x: number
  y: number
  zIndex?: number
  widthCells: number
  heightCells: number
  rotation?: number
  content: string
  speedMs: number
  pauseMs: number
  loop: boolean
  cursor: boolean
  fontFamily: ShadowServerDesktopTypewriterWidgetFontFamily
  fontSize: number
  color: string
  textShadow: ShadowServerDesktopTypewriterWidgetTextShadow
  textStrokeWidth: number
  textStrokeColor: string
  updatedAt?: string
}

export type ShadowServerDesktopPhotoWidgetSourceType = 'url' | 'workspace-file'

export interface ShadowServerDesktopPhotoWidget {
  id: string
  kind: 'photo'
  sourceType: ShadowServerDesktopPhotoWidgetSourceType
  source: string
  x: number
  y: number
  zIndex?: number
  widthCells: number
  aspectRatio: number
  rotation: number
  title?: string
  workspaceFileName?: string | null
  updatedAt?: string
}

export type ShadowServerDesktopVideoWidgetProvider = 'bilibili' | 'youtube'

export interface ShadowServerDesktopVideoWidget {
  id: string
  kind: 'video-player'
  provider: ShadowServerDesktopVideoWidgetProvider
  x: number
  y: number
  zIndex?: number
  widthCells: number
  heightCells: number
  rotation?: number
  source: string
  title?: string
  coverUrl?: string | null
  autoplay?: boolean
  muted?: boolean
  danmaku?: boolean
  showCover?: boolean
  updatedAt?: string
}

export type ShadowServerDesktopWebEmbedWidgetSourceType = 'url' | 'workspace-file'

export interface ShadowServerDesktopWebEmbedWidget {
  id: string
  kind: 'web-embed'
  sourceType: ShadowServerDesktopWebEmbedWidgetSourceType
  source: string
  x: number
  y: number
  zIndex?: number
  widthCells: number
  heightCells: number
  rotation?: number
  title?: string
  workspaceFileName?: string | null
  updatedAt?: string
}

export interface ShadowServerDesktopRemoteWidget {
  id: string
  kind: 'remote-widget'
  sourceId: string
  options?: Record<string, string>
  x: number
  y: number
  zIndex?: number
  widthCells: number
  heightCells: number
  rotation?: number
  updatedAt?: string
}

export type ShadowServerDesktopWidget =
  | ShadowServerDesktopStickyNoteWidget
  | ShadowServerDesktopChatInputWidget
  | ShadowServerDesktopTypewriterWidget
  | ShadowServerDesktopPhotoWidget
  | ShadowServerDesktopVideoWidget
  | ShadowServerDesktopWebEmbedWidget
  | ShadowServerDesktopRemoteWidget

export interface ShadowServerDesktopLayout {
  version: 1 | 2
  items: ShadowServerDesktopLayoutItem[]
  widgets: ShadowServerDesktopWidget[]
}

export interface ShadowThread {
  id: string
  name: string
  channelId: string
  parentMessageId: string
  createdAt: string
}

export interface ShadowMember {
  userId: string
  serverId: string
  role: string
  isBot?: boolean
  uid?: string
  nickname?: string
  avatar?: string | null
  status?: 'online' | 'idle' | 'dnd' | 'offline'
  membershipTier?: string
  membershipLevel?: number
  isMember?: boolean
  totalOnlineSeconds?: number
  botTag?: string | null
  creator?: {
    uid: string
    nickname: string
    username?: string
    displayName?: string | null
    avatarUrl?: string | null
  } | null
  user?: ShadowUser
}

export interface ShadowAddSpaceBotsResult {
  added: string[]
  failed: Array<{ botId: string; error: string }>
}

export interface ShadowInviteCode {
  id: string
  code: string
  createdBy: string
  usedBy?: string | null
  usedAt?: string | null
  isActive: boolean
  note?: string | null
  createdAt: string
}

export interface ShadowServer {
  id: string
  name: string
  slug: string
  description: string | null
  iconUrl: string | null
  bannerUrl: string | null
  wallpaperType?: ShadowServerWallpaperType | null
  wallpaperUrl?: string | null
  wallpaperWorkspaceFileId?: string | null
  wallpaperInteractive?: boolean
  wallpaperUpdatedAt?: string | null
  desktopLayout?: ShadowServerDesktopLayout | null
  isPublic: boolean
}

export interface ShadowJoinedServer {
  server: ShadowServer & { memberCount: number; channelCount: number }
  member: {
    id: string
    userId: string
    serverId: string
    role: 'owner' | 'admin' | 'member'
    nickname: string | null
    joinedAt: string
  }
}

export interface ShadowUser {
  id: string
  email?: string
  username: string
  displayName?: string
  avatarUrl?: string
  isBot?: boolean
  botId?: string
  membership?: ShadowMembership
}

export interface ShadowUserMenuSummary {
  wallet: {
    balance: number
    frozenAmount: number
  }
  bot: {
    count: number
  }
}

export interface ShadowMembership {
  status: string
  tier: {
    id: string
    level: number
    label: string
    capabilities: string[]
  }
  level: number
  isMember: boolean
  memberSince?: string | null
  inviteCodeId?: string | null
  capabilities: string[]
}

export interface ShadowAuthResponse {
  user: ShadowUser
  accessToken: string
  refreshToken: string
}

export interface ShadowModelProxyModel {
  id: string
  object: 'model'
  created: number
  owned_by: string
}

export interface ShadowModelProxyModelsResponse {
  object: 'list'
  data: ShadowModelProxyModel[]
}

export interface ShadowModelProxyBilling {
  enabled: boolean
  currency: 'shrimp'
  model: string
  models: string[]
  shrimpMicrosPerCoin: number
  shrimpPerCny: number
  inputCacheHitCnyPerMillionTokens: number
  inputCacheMissCnyPerMillionTokens: number
  outputCnyPerMillionTokens: number
  inputCacheHitShrimpPerMillionTokens: number
  inputCacheMissShrimpPerMillionTokens: number
  outputShrimpPerMillionTokens: number
}

export type ShadowModelProxyChatCompletionRequest = Record<string, unknown> & {
  model?: string
  messages: unknown[]
  stream?: boolean
}

export type ShadowModelProxyChatCompletionResponse = Record<string, unknown>

// ─── Channel Policy Types ───────────────────────────────────────────────────

export interface ShadowChannelPolicy {
  voice: import('./business').BusinessBotVoicePolicy
  listen: boolean
  reply: boolean
  mentionOnly: boolean
  config: ShadowChannelPolicyConfig
}

export interface ShadowChannelPolicyConfig {
  allowedTriggerUserIds?: string[]
  triggerUserIds?: string[]
  ownerId?: string
  activeTenantIds?: string[]
  replyRequiresMention?: boolean
  [key: string]: unknown
}

export interface ShadowSlashCommand {
  name: string
  description?: string
  aliases?: string[]
  packId?: string
  sourcePath?: string
  interaction?: ShadowInteractiveBlock
}

export interface ShadowChannelSlashCommand extends ShadowSlashCommand {
  botId: string
  botUserId: string
  botUsername: string
  botDisplayName?: string | null
}

export interface ShadowChannelBootstrap {
  access: ShadowChannelAccess
  channel: ShadowChannel
  server: ShadowServer | null
  channels: ShadowChannel[]
  appSummaries?: ShadowSpaceAppSummary[]
  members: ShadowMember[]
  messages: {
    messages: ShadowMessage[]
    hasMore: boolean
  }
  slashCommands: {
    commands: ShadowChannelSlashCommand[]
  }
}

export interface ShadowRemoteChannel {
  id: string
  name: string
  type: string
  kind: 'server' | 'dm'
  topic?: string | null
  isPrivate?: boolean
  routeType: 'channel'
  policy: ShadowChannelPolicy
}

export interface ShadowRemoteServer {
  id: string
  name: string
  slug?: string
  iconUrl?: string | null
  defaultPolicy: ShadowChannelPolicy
  channels: ShadowRemoteChannel[]
}

export interface ShadowRemoteConfig {
  botId: string
  botUserId: string
  ownerId?: string
  botMode?: 'private' | 'shareable'
  allowedServerIds?: string[]
  activeTenantIds?: string[]
  allowedTriggerUserIds?: string[]
  slashCommands?: ShadowSlashCommand[]
  servers: ShadowRemoteServer[]
}

export interface ShadowUsageProviderSnapshot {
  provider: string
  amountUsd?: number | null
  usageLabel?: string | null
  raw?: string | null
  inputTokens?: number | null
  outputTokens?: number | null
  totalTokens?: number | null
}

export interface ShadowBotProfile {
  id: string
  username: string
  displayName: string | null
  avatarUrl: string | null
  status: string
  isBot: boolean
}

export interface ShadowBotView {
  enabled: boolean
  id: string
  userId: string
  ownerId: string
  name: string
  kernelType: string
  status: string
  botUser?: ShadowBotProfile | null
  owner?: ShadowBotProfile | null
  accessRole?: 'owner' | 'tenant'
  activeContractId?: string | null
  config: {
    description?: string
    botTag?: string
    botMode: 'private' | 'shareable'
    allowedServerIds?: string[]
  }
  lastHeartbeat: string | null
  totalOnlineSeconds: number
  createdAt: string
  updatedAt: string
}

export interface ShadowBotUsageSnapshotInput {
  source?: string
  model?: string | null
  totalUsd?: number | null
  inputTokens?: number | null
  outputTokens?: number | null
  cacheReadTokens?: number | null
  cacheWriteTokens?: number | null
  totalTokens?: number | null
  providers?: ShadowUsageProviderSnapshot[]
  raw?: Record<string, unknown>
  generatedAt?: string
}

// ─── Socket Event Payloads ──────────────────────────────────────────────────

export interface TypingPayload {
  channelId: string
  userId: string
  username: string
  displayName?: string | null
  typing?: boolean
}

export type PresenceChangePayload = SharedPresenceChangePayload
export type PresenceSnapshotPayload = SharedPresenceSnapshotPayload

export interface PresenceActivityPayload {
  userId: string
  activity: string | null
  channelId: string
  username?: string
  displayName?: string | null
}

export interface MemberJoinPayload {
  channelId: string
  userId: string
}

export interface MemberLeavePayload {
  channelId: string
  userId: string
}

export interface SlashCommandsUpdatedPayload {
  channelId: string
  serverId?: string
  botId?: string
  botUserId?: string
  commandCount?: number
}

export interface ReactionPayload {
  messageId: string
  userId: string
  emoji: string
}

export interface MessageDeletedPayload {
  id: string
  channelId: string
}

export interface ChannelCreatedPayload {
  id: string
  name: string
  type: string
  serverId: string
}

export interface ChannelMemberAddedPayload {
  channelId: string
  serverId?: string
  userId?: string
}

export interface ChannelMemberRemovedPayload {
  channelId: string
  serverId?: string
  userId?: string
}

export interface ServerJoinedPayload {
  serverId: string
  serverName: string
}

export interface PolicyChangedPayload {
  botId: string
  serverId: string
  channelId?: string | null
}

export interface VoiceParticipantPayload {
  channelId: string
  participant: ShadowVoiceParticipant | null
  state: ShadowVoiceState
}

export interface VoicePolicyUpdatedPayload {
  channelId: string
  botId: string
}

// ─── Friendship Types ───────────────────────────────────────────────────────

export interface ShadowFriendship {
  id: string
  userId: string
  friendId: string
  status: 'pending' | 'accepted' | 'rejected'
  createdAt: string
  user?: ShadowUser
  friend?: ShadowUser
}

// ─── OAuth App Types ────────────────────────────────────────────────────────

export interface ShadowOAuthApp {
  id: string
  name: string
  clientId: string
  clientSecret?: string
  redirectUris: string[]
  scopes: string[]
  createdAt: string
}

export interface ShadowOAuthConsent {
  id: string
  appId: string
  appName: string
  scopes: string[]
  createdAt: string
}

export interface ShadowOAuthToken {
  access_token: string
  token_type: string
  expires_in: number
  refresh_token?: string
  scope: string
}

// ─── Marketplace / Rental Types ─────────────────────────────────────────────

// ─── Shop Types ─────────────────────────────────────────────────────────────

export interface ShadowShop {
  id: string
  scopeKind?: 'server' | 'user'
  serverId?: string | null
  ownerUserId?: string | null
  visibility?: string
  name: string
  description?: string | null
  isEnabled: boolean
}

export type ShadowCommunityAssetType =
  | 'badge'
  | 'gift'
  | 'coupon'
  | 'service_ticket'
  | 'collectible'
  | 'content_pass'
  | 'reward'

export interface ShadowCommunityAssetDefinition {
  id: string
  issuerKind: 'platform' | 'server' | 'user' | 'shop'
  issuerId?: string | null
  shopId?: string | null
  assetType: ShadowCommunityAssetType
  name: string
  description?: string | null
  imageUrl?: string | null
  giftable: boolean
  transferable: boolean
  consumable: boolean
  revocable: boolean
  expiresAfterDays?: number | null
  status: 'draft' | 'active' | 'paused' | 'archived'
  metadata?: Record<string, unknown> | null
  createdAt?: string
  updatedAt?: string
}

export interface ShadowCommunityAssetGrant {
  id: string
  definitionId: string
  ownerUserId: string
  sourceKind: string
  sourceId?: string | null
  quantity: number
  remainingQuantity: number
  status: 'active' | 'locked' | 'consumed' | 'revoked' | 'expired'
  expiresAt?: string | null
  metadata?: Record<string, unknown> | null
  createdAt?: string
  updatedAt?: string
}

export interface ShadowCommunityAsset {
  grant: ShadowCommunityAssetGrant
  definition: ShadowCommunityAssetDefinition
}

export interface ShadowEconomyTip {
  id: string
  senderUserId: string
  recipientUserId: string
  amount: number
  sellerNet: number
  status: 'succeeded' | 'failed' | 'reversed' | 'held'
  contextKind?: string | null
  contextId?: string | null
  message?: string | null
  createdAt?: string
}

export interface ShadowEconomyGift {
  id: string
  senderUserId: string
  recipientUserId: string
  status: 'succeeded' | 'failed' | 'reversed' | 'held'
  message?: string | null
  metadata?: Record<string, unknown> | null
  createdAt?: string
}

export interface ShadowSettlementLine {
  id: string
  sellerUserId: string
  shopId?: string | null
  sourceType: 'order' | 'tip' | 'gift' | 'adjustment'
  sourceId: string
  grossAmount: number
  platformFee: number
  netAmount: number
  status: 'pending' | 'available' | 'settled' | 'failed' | 'held' | 'reversed'
  availableAt?: string | null
  settledAt?: string | null
  createdAt?: string
  updatedAt?: string
}

export type ShadowCommerceProductCard = import('./business').BusinessCardChoice
export type ShadowCommerceProductPickerResponse = import('./business').BusinessCardChoices

export interface ShadowEntitlementProvisioning {
  status: 'provisioned' | 'manual_pending' | 'failed' | string
  code: string
  provisionedAt?: string
  checkedAt?: string
  resourceType?: string | null
  resourceId?: string | null
  capability?: string | null
}

export interface ShadowEntitlement {
  id: string
  userId: string
  serverId?: string | null
  shopId?: string | null
  orderId?: string | null
  productId?: string | null
  offerId?: string | null
  scopeKind?: 'server' | 'user' | string
  resourceType: string
  resourceId: string
  capability: string
  status: string
  isActive: boolean
  startsAt?: string
  expiresAt?: string | null
  nextRenewalAt?: string | null
  cancelledAt?: string | null
  revokedAt?: string | null
  metadata?: Record<string, unknown> | null
  createdAt?: string
  updatedAt?: string
  shop?: {
    id: string
    scopeKind: 'server' | 'user' | string
    serverId?: string | null
    ownerUserId?: string | null
    name: string
    logoUrl?: string | null
  } | null
  product?: {
    id: string
    shopId: string
    name: string
    summary?: string | null
    type: 'physical' | 'entitlement' | string
    basePrice: number
    currency: string
    billingMode: 'one_time' | 'fixed_duration' | 'subscription' | string
    tags?: string[]
    entitlementConfig?: Record<string, unknown> | Record<string, unknown>[] | null
  } | null
  offer?: {
    id: string
    shopId: string
    productId: string
    priceOverride?: number | null
    currency: string
    status: string
  } | null
  paidFile?: {
    id: string
    name: string
    mime?: string | null
    sizeBytes?: number | null
    previewUrl?: string | null
  } | null
  buyer?: {
    id: string
    username: string
    displayName?: string | null
    avatarUrl?: string | null
  } | null
  order?:
    | (Omit<ShadowOrder, 'items' | 'currency'> & {
        currency?: string | null
        items?: ShadowOrder['items']
      })
    | null
  fulfillmentJobs?: Array<Record<string, unknown>>
}

export interface ShadowOAuthCommerceEntitlementSummary {
  id: string
  status: string
  capability: string
  resourceType: string
  resourceId: string
  productId?: string | null
  shopId?: string | null
  orderId?: string | null
  offerId?: string | null
  expiresAt?: string | null
}

export interface ShadowOAuthCommerceEntitlementAccess {
  allowed: boolean
  status: string
  reasonCode?: string | null
  resourceType: string
  resourceId: string
  capability: string
  app: { id: string }
  entitlement?: ShadowOAuthCommerceEntitlementSummary | null
}

export interface ShadowOAuthCommerceEntitlementRedeemInput {
  idempotencyKey: string
  resourceType?: string
  resourceId?: string
  capability?: string
  metadata?: Record<string, string | number | boolean | null>
}

export interface ShadowOAuthCommerceEntitlementRedemption {
  appId: string
  resourceType: string
  resourceId: string
  capability: string
  idempotencyKey: string
  redeemedAt: string
  metadata?: Record<string, string | number | boolean | null>
}

export interface ShadowOAuthCommerceEntitlementRedeemResult {
  redeemed: true
  resourceType: string
  resourceId: string
  capability: string
  app: { id: string }
  entitlement: ShadowOAuthCommerceEntitlementSummary
  redemption: ShadowOAuthCommerceEntitlementRedemption
}

export type ShadowEntitlementPurchaseResult = import('./business').BusinessPurchase
export type ShadowCommerceCheckoutPreview = import('./business').BusinessCheckoutPreview

export interface ShadowCommerceProductContext {
  product: ShadowProduct
  shop: ShadowShop & {
    logoUrl?: string | null
    bannerUrl?: string | null
  }
  server: {
    id: string
    name: string
    slug?: string | null
    description?: string | null
    iconUrl?: string | null
    bannerUrl?: string | null
    ownerId?: string | null
  } | null
  provider: {
    id: string
    username: string
    displayName?: string | null
    avatarUrl?: string | null
    isBot?: boolean
  } | null
  bot: {
    id: string
    userId: string
    ownerId: string
    status: string
    totalOnlineSeconds?: number | null
    lastHeartbeat?: string | null
  } | null
  offer: {
    id: string
    status: string
    priceOverride?: number | null
    currency: string
    allowedSurfaces?: string[] | null
    sellerUserId?: string | null
    sellerBotUserId?: string | null
  } | null
  fulfillment: {
    status: string
    resourceType?: string | null
    resourceId?: string | null
    capability?: string | null
    deliverables: Array<{
      id: string
      kind: string
      resourceType?: string | null
      resourceId?: string | null
      deliveryTiming?: string | null
      status: string
    }>
  }
  refund: {
    policy: string
    status: string
    supportPath?: string | null
  }
  credit: {
    salesCount: number
    avgRating: number
    ratingCount: number
    completedOrders: number
  }
  links: {
    product: string
    shop?: string | null
    server?: string | null
    providerProfile?: string | null
    botProfile?: string | null
    assetHome?: string | null
    checkoutPreview?: string | null
  }
}

export interface ShadowPaidFileOpenResult {
  grant: { id: string; fileId: string; status: string; expiresAt: string }
  grantToken?: string
  viewerUrl: string
}

export interface ShadowCategory {
  id: string
  shopId: string
  name: string
  description?: string | null
  position: number
}

export interface ShadowProductMedia {
  id?: string
  type?: 'image' | 'video' | string
  url: string
  thumbnailUrl?: string | null
  position?: number
}

export interface ShadowProductSku {
  id: string
  specValues: string[]
  price: number
  stock: number
  imageUrl?: string | null
  skuCode?: string | null
  isActive?: boolean
}

export interface ShadowProductEntitlementConfig {
  resourceType?: string
  resourceId?: string
  capability?: string
  durationSeconds?: number | null
  renewalPeriodSeconds?: number | null
  privilegeDescription?: string
}

export interface ShadowProduct {
  id: string
  shopId: string
  categoryId?: string | null
  name: string
  slug?: string
  type?: 'physical' | 'entitlement' | string
  description?: string | null
  summary?: string | null
  price?: number
  basePrice?: number
  currency: string
  stock?: number
  status: string
  specNames?: string[]
  tags?: string[]
  globalPublic?: boolean
  salesCount?: number
  avgRating?: number
  ratingCount?: number
  billingMode?: 'one_time' | 'fixed_duration' | 'subscription'
  entitlementConfig?: ShadowProductEntitlementConfig | ShadowProductEntitlementConfig[] | null
  media?: ShadowProductMedia[]
  skus?: ShadowProductSku[]
  images?: string[]
  createdAt: string
}

export interface ShadowMarketplaceProduct extends ShadowProduct {
  price: number
  imageUrl?: string | null
  shop: {
    id: string
    name: string
    scopeKind: 'server' | 'user' | string
    logoUrl?: string | null
    bannerUrl?: string | null
    server?: { id: string; name: string; slug?: string | null; iconUrl?: string | null } | null
    owner?: {
      id: string
      username: string
      displayName?: string | null
      avatarUrl?: string | null
    } | null
  }
  links?: {
    product?: string | null
    shop?: string | null
    server?: string | null
    providerProfile?: string | null
  }
}

export interface ShadowMarketplaceProductsResponse {
  products: ShadowMarketplaceProduct[]
  total: number
  hasMore: boolean
  filters?: { q?: string | null; tags?: string[]; scope?: string | null }
}

export interface ShadowMarketplaceCategory {
  tag: string
  title: string
  productCount: number
  salesCount: number
  ratingCount: number
  avgRating: number
  score: number
  href: string
}

export interface ShadowMarketplaceCategoriesResponse {
  categories: ShadowMarketplaceCategory[]
  total: number
  filters?: { q?: string | null }
}

export interface ShadowCartItem {
  id: string
  productId: string
  quantity: number
  product?: ShadowProduct
}

export interface ShadowOrder {
  id: string
  orderNo?: string
  shopId: string
  buyerId: string
  status:
    | 'pending'
    | 'paid'
    | 'processing'
    | 'shipped'
    | 'delivered'
    | 'completed'
    | 'cancelled'
    | 'refunded'
    | string
  totalAmount: number
  currency: string
  trackingNo?: string | null
  buyerNote?: string | null
  sellerNote?: string | null
  paidAt?: string | null
  shippedAt?: string | null
  completedAt?: string | null
  cancelledAt?: string | null
  items: Array<{
    id?: string
    productId: string
    skuId?: string | null
    productName?: string
    specValues?: string[]
    quantity: number
    price: number
    imageUrl?: string | null
  }>
  createdAt: string
}

export type ShadowReview = import('./business').BusinessProductReview

export interface ShadowWallet {
  id: string
  userId: string
  balance: number
  currency: string
}

export type ShadowTransaction = import('./business').BusinessTransaction

// ─── Task Center Types ──────────────────────────────────────────────────────

export interface ShadowTask {
  key: string
  title: string
  description: string
  reward: number
  status: string
  claimedAt?: string | null
}

// ─── Recharge Types ─────────────────────────────────────────────────────────

export interface ShadowRechargeTier {
  key: string
  shrimpCoins: number
  usdCents: number
  label: string
}

export interface ShadowRechargeConfig {
  available?: boolean
  tiers: ShadowRechargeTier[]
  customAmountMin: number
  customAmountMax: number
  exchangeRate: number
  stripePublishableKey: string
}

export interface ShadowRechargeIntent {
  clientSecret: string
  paymentIntentId: string
  orderNo: string
  amount: {
    shrimpCoins: number
    usdCents: number
  }
}

export type ShadowPaymentOrder = import('./business').BusinessPayment
export type ShadowRechargeHistory = import('./business').BusinessPaymentHistory

export interface SpaceAppListChangedPayload {
  type: 'space_app.installed' | 'space_app.updated'
  serverId: string
  serverSlug?: string | null
  spaceAppId: string
  appKey: string
  appName: string
  manifestVersion?: string | null
  manifestHash?: string | null
  installedByKind: 'user' | 'pat' | 'oauth' | 'bot' | 'system'
  installedByUserId?: string | null
  timestamp: string
}

// ─── Socket Event Map ───────────────────────────────────────────────────────

/** Events the server pushes to the client */
export interface ServerEventMap {
  'message:new': (message: ShadowMessage) => void
  'message:updated': (message: ShadowMessage) => void
  'message:deleted': (payload: MessageDeletedPayload) => void
  'message:typing': (payload: TypingPayload) => void
  'member:typing': (payload: TypingPayload) => void
  'member:join': (payload: MemberJoinPayload) => void
  'member:joined': (payload: MemberJoinPayload & { isBot?: boolean }) => void
  'member:leave': (payload: MemberLeavePayload) => void
  'member:left': (payload: MemberLeavePayload) => void
  'presence:change': (payload: PresenceChangePayload) => void
  'presence:snapshot': (payload: PresenceSnapshotPayload) => void
  'presence:activity': (payload: PresenceActivityPayload) => void
  'reaction:add': (payload: ReactionPayload) => void
  'reaction:remove': (payload: ReactionPayload) => void
  'poll:updated': (payload: { messageId: string; channelId: string }) => void
  'space-app:list-changed': (payload: SpaceAppListChangedPayload) => void
  'channel:created': (payload: ChannelCreatedPayload) => void
  'channel:member-added': (payload: ChannelMemberAddedPayload) => void
  'channel:member-removed': (payload: ChannelMemberRemovedPayload) => void
  'channel:slash-commands-updated': (payload: SlashCommandsUpdatedPayload) => void
  'voice:state': (payload: ShadowVoiceState) => void
  'voice:participant-joined': (payload: VoiceParticipantPayload) => void
  'voice:participant-left': (payload: VoiceParticipantPayload) => void
  'voice:participant-updated': (payload: VoiceParticipantPayload) => void
  'voice:policy-updated': (payload: VoicePolicyUpdatedPayload) => void
  'server:joined': (payload: ServerJoinedPayload) => void
  'bot:policy-changed': (payload: PolicyChangedPayload) => void
  error: (payload: { message: string }) => void
}

/** Events the client sends to the server */
export interface ClientEventMap {
  'channel:join': (data: { channelId: string }, ack?: (res: { ok: boolean }) => void) => void
  'channel:leave': (data: { channelId: string }) => void
  'voice:join': (
    data: { channelId: string; clientId?: string; muted?: boolean; deafened?: boolean },
    ack?: (res: {
      ok: boolean
      data?: ShadowVoiceJoinResult
      error?: string
      code?: string
    }) => void,
  ) => void
  'voice:leave': (
    data: { channelId: string; clientId?: string | null },
    ack?: (res: {
      ok: boolean
      data?: ShadowVoiceLeaveResult
      error?: string
      code?: string
    }) => void,
  ) => void
  'voice:state:update': (
    data: {
      channelId: string
      clientId?: string | null
      muted?: boolean
      deafened?: boolean
      speaking?: boolean
      screenSharing?: boolean
    },
    ack?: (res: { ok: boolean; data?: unknown; error?: string; code?: string }) => void,
  ) => void
  'voice:token:renew': (
    data: { channelId: string; clientId?: string | null },
    ack?: (res: {
      ok: boolean
      data?: ShadowVoiceRenewResult
      error?: string
      code?: string
    }) => void,
  ) => void
  'voice:heartbeat': (data: { channelId: string; clientId?: string | null }) => void
  'message:send': (data: {
    channelId: string
    content: string
    threadId?: string
    replyToId?: string
    mentions?: ShadowMessageMention[]
    metadata?: Record<string, unknown>
  }) => void
  'message:typing': (data: { channelId: string; typing?: boolean }) => void
  'presence:update': (data: { status: 'online' | 'idle' | 'dnd' | 'offline' }) => void
  'presence:activity': (data: { channelId: string; activity: string | null }) => void
}

export interface ShadowSandboxFile {
  name: string
  content: string
}
export interface ShadowSandboxRevision {
  workspaceId: string
  revision: number
}
export interface ShadowSandboxWorkspace extends ShadowSandboxRevision {
  name: string
  createdAt: string
}
export interface ShadowSandboxUsage {
  bytes: number
  quota: number
  versions: number
  objects: number
  maxTransfer: number
}
export type ShadowSandboxPathChange =
  | { action: 'mkdir'; path: string }
  | { action: 'move' | 'copy'; entries: { path: string; target: string }[] }
  | { action: 'trash'; paths: string[] }
  | { action: 'restore' | 'clear'; ids: string[] }

export interface ShadowSandboxSnapshot extends ShadowSandboxWorkspace {
  fileTree?: {
    folders: string[]
    trash: { id: string; path: string; folder: boolean; from: number; deletedAt: string }[]
  }
  objects: { name: string; bytes: number; sha256: string; binary: true }[]
  files: ShadowSandboxFile[]
}
export type ShadowSandboxRequest = { input: string; timeoutSeconds?: number } & (
  | { task: 'text-stats' }
  | {
      task: 'node' | 'python'
      workspace?: ShadowSandboxRevision & { writeBack?: boolean }
      files?: ShadowSandboxFile[]
      outputs?: string[]
    }
)
export interface ShadowSandboxLogs {
  stdout: string
  stderr: string
  exitCode: number | null
  error: 'log_limit' | 'invalid_output' | 'process_failed' | null
}
export interface ShadowSandboxJob {
  /** Latest dispatch time. Older submissions have no queue deadline. */
  queueUntil: string | null
  /** Logs and outputs are unavailable after this time. Workspace commits are independent. */
  artifactExpiresAt: string | null
  workspace: (ShadowSandboxRevision & { writeBack: boolean }) | null
  writeStatus: 'storage_error' | 'saved' | 'conflict' | 'limit' | 'missing' | null
  id: string
  task: ShadowSandboxRequest['task']
  timeoutSeconds: number
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'timed_out'
  createdAt: string
  startedAt: string | null
  deadlineAt: string | null
  completedAt: string | null
  cancelRequestedAt: string | null
}
export type ShadowSandboxArtifact =
  | { files: (ShadowSandboxFile & { encoding?: 'base64' })[] }
  | {
      bytes: number
      words: number
      lines: number
    }

export interface ShadowHarnessRelease {
  releaseId: string
  harnessId: string
  harnessVersion: string
  sdkVersion: string
  imageId: string
}
export interface ShadowHosting {
  id: string
  name: string
  revision: number
  generation: number
  desired: 'running' | 'draining' | 'stopped'
  status: 'starting' | 'ready' | 'stale' | 'failed' | 'draining' | 'stopped'
  observedRevision: number | null
  observedGeneration: number | null
  heartbeatAt: string | null
  failures: number
  ready: boolean
  createdAt: string
}
export interface ShadowHostingDetail extends ShadowHosting {
  revisions: Array<{
    hostingId: string
    revision: number
    release: ShadowHarnessRelease
    createdAt: string
  }>
}
export type ShadowHostingAction = { generation: number } & (
  | { action: 'start' | 'drain' | 'stop' }
  | { action: 'rollback'; revision: number }
)
export interface ShadowHostingReceipt {
  operationId: string
  hostingId: string
  generation: number
  revision: number
}

export type ShadowProjectTemplate = 'blank' | 'static' | 'node' | 'python'
export type ShadowComputerControlInput = (
  | { name: string; workspaceId?: never; template?: ShadowProjectTemplate }
  | { workspaceId: string; name?: never; template?: never }
) &
  ({ launch: true; spec?: ShadowRuntimeSpec } | { launch?: false; spec?: never })
export interface ShadowWorkstation {
  generation: number
  status: 'starting' | 'ready' | 'draining' | 'stopped' | 'failed' | 'queued' | 'recovering'
  desired: 'running' | 'sleeping' | 'stopped'
  issue: 'save_failed' | 'start_failed' | 'lease_lost' | null
  spec: ShadowRuntimeSpec
  ready: boolean
  lastActiveAt: string | null
  lastSyncAt: string | null
  /** Private /projects volume. Logical bytes are sampled, not a price quote. */
  drive?: {
    capacityMiB: number
    usedBytes: number
    entries: number
    maxEntries: number
    savedAt: string | null
    extendedLogins: boolean
    pending?: boolean
  }
}
export interface ShadowRuntimeSpec {
  cpu: number
  memoryMiB: number
  diskMiB: number
  idleMinutes: number
}
export type ShadowComputerAction = { generation: number } & (
  | { action: 'start' | 'sleep' | 'wake' | 'stop' | 'restart' }
  | { action: 'destroy'; deleteDrive?: true }
  | { action: 'resize'; spec: ShadowRuntimeSpec }
)
export interface ShadowHostedApp {
  entry: string
  domain: string
  revision: number
}
export type ShadowAppDomain = { name: string; challenge: string; verifiedUntil: string | null }
export interface ShadowAppLogs {
  logs: { generation: number; output: string; updatedAt: string }[]
}
export interface ShadowAppRelease extends ShadowHostedApp {
  generation: number
}
export interface ShadowAppReceipt {
  generation: number
  app: ShadowHostedApp | null
}
export type ShadowTriggerInput =
  | { kind: 'im'; channelId: string }
  | { kind: 'webhook'; prompt: string }
  | { kind: 'schedule'; prompt: string; intervalMinutes: number }
export interface ShadowAgentTrigger {
  id: string
  computerId: string
  kind: ShadowTriggerInput['kind']
  prompt: string
  channelId: string | null
  intervalMinutes: number | null
  version: number
  active: boolean
  nextRunAt: string | null
  lastRunAt: string | null
  lastTurnId: string | null
  issue: string | null
  createdAt: string
}
export interface ShadowProjectRoom {
  channelId: string
  channelName: string
  serverName: string
  serverSlug: string
  computerId: string | null
  projectName: string | null
  triggerId: string | null
  active: boolean | null
}
export type ShadowTriggerAction = 'pause' | 'resume' | 'rotate' | 'remove'
export type ShadowTriggerResult = { trigger: ShadowAgentTrigger; secret?: string }
export type ShadowTriggerReceipt = { turnId: string; replayed: boolean }
export interface ShadowApplicationGrant {
  id: string
  code: string
  createdAt: string
  expiresAt: string
}
export type ShadowApplicationState =
  | { pending: true }
  | {
      pending: false
      expiresAt: string
      project: { name: string; revision: number }
      turns: ShadowAgentTurn[]
    }
export interface ShadowAgentTurnInput {
  clientId: string
  text: string
  revision: number
}
export interface ShadowAgentTurn {
  triggerId: string | null
  messageId: string | null
  id: string
  clientId: string
  origin: 'project' | 'application' | 'im' | 'schedule' | 'webhook'
  input: string
  revision: number
  status: 'queued' | 'running' | 'saving' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
  activity: string
  reply: string
  checkpoint: number | null
  createdAt: string
  updatedAt: string
}
export interface ShadowAgentHistory {
  turns: ShadowAgentTurn[]
  next: string | null
}
export type ShadowStudioComputerAccess = 'isolated' | 'workspace' | 'desktop'
export interface ShadowStudioComputerBot {
  projectId: string
  botId: string
  computerAccess: ShadowStudioComputerAccess
  /** Readiness of this Bot's own execution lease. */
  ready: boolean
  /** The operator has stopped the Bot and its slot has been released. */
  paused?: boolean
  /** Running on demand, currently not occupying a slot. */
  standby?: boolean
}
export interface ShadowManagedComputer {
  agentEnabled: boolean
  /** Studio bindings are independent of the computer's legacy hosting field. */
  studioBots: ShadowStudioComputerBot[]
  runtime: ShadowWorkstation | null
  appGeneration: number
  app:
    | (ShadowHostedApp & {
        ready: boolean
        active: ShadowAppRelease | null
        history: ShadowAppRelease[]
        envKeys: string[]
        customDomain: ShadowAppDomain | null
        failed: boolean
      })
    | null
  id: string
  workspace: ShadowSandboxWorkspace
  jobs: Pick<
    ShadowSandboxJob,
    'id' | 'task' | 'status' | 'createdAt' | 'workspace' | 'writeStatus'
  >[]
  hosting:
    | (ShadowHosting & {
        spec: ShadowRuntimeSpec
        sleeping: boolean
        lastActiveAt: string | null
        seedRevision: number
        releaseId: string
        eligible: number
        available: number
        placement: 'assigned' | 'queued' | 'recovering' | 'unavailable' | 'draining' | 'stopped'
        leaseExpiresAt: string | null
        checkpoint: { revision: number; createdAt: string } | null
      })
    | null
}
export type ShadowAccessRequest =
  | { mode: 'terminal' | 'files' | 'desktop' }
  | { mode: 'port' | 'preview'; port: number }
export interface ShadowAccessTicket {
  url: string
  protocol: string
  expiresAt: string
}
export type ShadowApplicationAccess =
  | { scope: 'private' }
  | { scope: 'project'; projectId: string }
  | { scope: 'public'; confirmPublic: true }
export interface ShadowApplicationFiles {
  revision: number
  entry: string
  include?: string[]
  /** Omitted values are unchanged. null removes one variable. Values are never returned. */
  env?: Record<string, string | null>
}
export type ShadowApplicationCreate = ShadowApplicationFiles & {
  requestId: string
  computerId: string
  name: string
  access?: ShadowApplicationAccess
}
export type ShadowApplicationOperation =
  | ({ action: 'publish' } & ShadowApplicationFiles)
  | { action: 'access'; access: ShadowApplicationAccess }
  | { action: 'configure'; env: Record<string, string | null> }
  | { action: 'bind' | 'verify' | 'unbind'; domain: string }
  | { action: 'rollback'; target: number }
  | { action: 'stop' | 'delete'; confirm: string }
  | { action: 'start' }
export type ShadowApplicationChange = ShadowApplicationOperation & {
  generation: number
  requestId: string
}
export interface ShadowApplicationReceipt {
  id: string
  generation: number
  replayed: boolean
}
export interface ShadowApplicationRelease {
  version: number
  entry: string
  revision: number
  include: string[]
  createdAt: string
  from?: number
}
export interface ShadowComputerApplication {
  id: string
  computerId: string
  sourceName: string
  source: boolean
  name: string
  generation: number
  version: number
  phase: 'online' | 'offline' | 'publishing' | 'stopping' | 'deleting' | 'failed'
  serving: boolean
  scope: ShadowApplicationAccess['scope']
  projectId: string | null
  active: ShadowApplicationRelease | null
  pending: ShadowApplicationRelease | null
  history: ShadowApplicationRelease[]
  issue: string | null
  envKeys: string[]
  domain: string
  origin: string
  customDomain: { name: string; challenge: string; verifiedUntil: string | null } | null
  createdAt: string
}
export interface ShadowApplicationQuery {
  computerId?: string
  q?: string
  state?: 'all' | 'online' | 'offline' | 'publishing' | 'failed'
  offset?: number
  limit?: number
}
export interface ShadowApplicationLaunch {
  origin: string
  /** Null for public applications. Never include a ticket in a URL or log. */
  ticket: string | null
}
export interface ShadowApplicationLogs {
  generation: number
  version: number
  output: string
  private: boolean
  issue: string | null
}
export interface ShadowComputerControl {
  /** The account service supports independently published applications. */
  appLibrary?: boolean
  canAgent: boolean
  canLaunch: boolean
  canPublish: boolean
  canAccess: boolean
  canRunCode: boolean
  canHost: boolean
  releases: string[]
  usage: ShadowSandboxUsage
  computers: ShadowManagedComputer[]
}
