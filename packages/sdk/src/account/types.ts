import type { ShadowStudioComputerAccess } from '../types'
export interface ShadowCreator {
  id: string
  name: string
  handle: string
  bio: string
  tags: string[]
  links: { url: string; label: string }[]
  avatarUrl: string | null
  createdAt: number
  updatedAt: number
}
export type ShadowProfileUpdate = Partial<
  Pick<ShadowCreator, 'name' | 'handle' | 'bio' | 'tags' | 'links' | 'avatarUrl'>
>
export type ShadowAccountSession = {
  user: ShadowCreator
  expiresAt: number
  emailVerified: boolean
}
export type ShadowAccountPermissions = {
  role: 'member' | 'curator' | 'admin'
  grants: {
    workspaces: boolean
    sandbox: boolean
    code: boolean
    computers: boolean
    launch: boolean
    apps: boolean
    harness: boolean
  }
  computerWorkerOnline: boolean
}
export type ShadowSignInProvider = 'google' | 'github'
export type ShadowSignInMethods = {
  issuer: string
  providers: ShadowSignInProvider[]
  linked: ShadowSignInProvider[]
}
export type ShadowSignInIntent = {
  provider: ShadowSignInProvider
  desktop?: boolean
  link?: boolean
  returnTo?: string
}
export type ShadowAccountDevice = {
  id: string
  current: boolean
  createdAt: number
  expiresAt: number
  userAgent: string | null
}
export type ShadowAccountLogin = {
  user: {
    id: string
    name: string
    email: string
    image: string | null
    emailVerified: boolean
    createdAt: string
    updatedAt: string
  }
}
export type ShadowProjectServices = {
  projectId: string
  name: string
  role: 'owner' | 'editor' | 'viewer'
  spaceId: string | null
  unread: number
  computerId: string | null
  workspaceId: string | null
}
export type ShadowProjectMessage = {
  id: string
  authorId: string
  name: string
  content: string
  createdAt: string
}
export type ShadowProjectMember = {
  userId: string
  name: string
  avatarUrl: string | null
  role: ShadowProjectServices['role']
}
export type ShadowProjectChannel = {
  id: string
  name: string
  topic: string | null
  position: number
  isDefault: boolean
  unread: number
  lastMessageAt: string | null
}
export type ShadowProjectChannels = {
  items: ShadowProjectChannel[]
  defaultChannelId: 'general'
  canManage: boolean
}
export type ShadowProjectReference = { pageId: string; nodeId?: string }
export const SHADOW_PROJECT_EMOJI = ['👍', '❤️', '🎉', '👀', '😂', '✅', '🔥', '🙏'] as const
export type ShadowProjectEmoji = (typeof SHADOW_PROJECT_EMOJI)[number]
export type ShadowProjectReaction = { emoji: ShadowProjectEmoji; count: number; mine: boolean }
export const SHADOW_PROJECT_ATTACHMENT_MAX_BYTES = 16 * 1024 * 1024
export type ShadowProjectAttachment = {
  id: string
  filename: string
  contentType: string
  size: number
}
export type ShadowProjectChannelMessage = ShadowProjectMessage & {
  channelId: string
  revision: number
  editedAt: string | null
  deleted: boolean
  isPinned: boolean
  threadRootId: string
  replyCount: number
  attachments: ShadowProjectAttachment[]
  replyToId: string | null
  mentionUserIds: string[]
  mentions: Pick<ShadowProjectMember, 'userId' | 'name'>[]
  reference: ShadowProjectReference | null
  reactions: ShadowProjectReaction[]
}
export type ShadowProjectMessageInput = {
  clientId: string
  content: string
  replyToId?: string
  mentionUserIds?: string[]
  reference?: ShadowProjectReference
}
export type ShadowProjectAttachmentInput = Omit<ShadowProjectMessageInput, 'content'> & {
  content?: string
}
export type ShadowProjectMessageQuery = {
  before?: string | null
  after?: string | null
  around?: string | null
  q?: string
  pinned?: boolean
  thread?: string | null
  signal?: AbortSignal
}
export type ShadowProjectMessagePage = ShadowServicePage<ShadowProjectChannelMessage> & {
  nextAfter: string | null
}
export type ShadowServicePage<T> = { items: T[]; nextCursor: string | null }
export type ShadowProjectDirectory = ShadowServicePage<ShadowProjectServices> & {
  selected?: ShadowProjectServices | null
}
export type ShadowProjectQuery = {
  q?: string
  selected?: string
  limit?: number
  signal?: AbortSignal
}
export type ShadowStudioProject = {
  id: string
  name: string
  ownerId: string
  spaceId: string | null
  revision: number
  contentRevision: number
  status: string
}
/** A display-only summary. The signed-in account never downloads model credentials. */
export type ShadowHostingAuthorization =
  | { kind: 'apiKey'; label: string; billing: 'account' | 'team'; vendor: 'deepseek' | 'openai' }
  | { kind: 'subscription'; label: string; billing: 'account'; vendor: 'chatgpt' }
  | { kind: 'required' }

export type ShadowPrivateHome = {
  generation: number
  enabled: boolean
  available: boolean
  canChange: boolean
  hasData: boolean
  /** Last authenticated checkpoint as Unix milliseconds. */
  savedAt: number | null
}
export type ShadowPrivateHomeChange = { generation: number; action: 'retain' | 'forget' }
export type ShadowPrivateHomeReceipt = Pick<ShadowPrivateHome, 'generation' | 'enabled'>

export type ShadowNativeHostingTarget = {
  authorization: ShadowHostingAuthorization
  computerId: string
  label: string
  revision: number
  activeBots: number
  /** Whether the owner may opt in to workstation access when creating a Bot. */
  computerAccess: boolean
  provider: 'opencode' | 'codex' | 'claude'
  profile: string
  version: string
  model: string
}
export type ShadowNativeHostingTargets = { targets: ShadowNativeHostingTarget[] }
export type ShadowNativeBotDefinition = {
  name: string
  /** Avatar key selected by the native Bot plugin, e.g. "cloud". */
  body: string
}
export type ShadowNativeHostedBotInput = {
  intent: string
  bot: ShadowNativeBotDefinition
  computerId: string
  revision: number
  /** Defaults to isolated. Only pass workspace or desktop after the owner's explicit consent. */
  computerAccess?: ShadowStudioComputerAccess
  profile: string
}
export type ShadowNativeHostedBot = { botId: string }
export type ShadowNativeReauthorization = ShadowNativeHostedBot & {
  intent: string
  computerId: string
  generation: number
  profile: string
}
/** Internal credits in integer millionths. Holds are excluded from totalMicros. */
export type ShadowNativeUsage = {
  unit: 'credit'
  intervals: number
  active: boolean
  reservedMs: string
  computeMicros: string
  settled: number
  limited: number
  rejected: number
  uncertain: number
  pending: number
  inputTokens: string
  outputTokens: string
  modelMicros: string
  heldMicros: string
  monthCommittedMicros: string
  modelBudgetMicros: string | null
  maxRequestMicros: string | null
  totalMicros: string
}
export type ShadowNativeRelease = { revision: number; releaseId: string; createdAt: string }
export type ShadowNativeBotState = ShadowNativeHostedBot & {
  modelAuthorized: boolean
  /** An automatically parked worker resumes when a new turn is queued. */
  standby: boolean
  provider: ShadowNativeHostingTarget['provider']
  version: string
  model: string
  releaseId: string
  revision: number
  generation: number
  desired: 'running' | 'draining' | 'stopped'
  phase: 'starting' | 'ready' | 'draining' | 'stopped' | 'failed'
  ready: boolean
  canStart: boolean
  releases: string[]
  revisions: ShadowNativeRelease[]
  usage: ShadowNativeUsage
}
export type ShadowNativeBotChange = { intent: string; generation: number } & (
  | { action: 'drain' | 'start' }
  | { action: 'publish'; releaseId: string }
  | { action: 'rollback'; revision: number }
)
export type ShadowNativeBotReceipt = ShadowNativeHostedBot & {
  operationId: string
  generation: number
  revision: number
}

export type ShadowStudioTemplate = {
  id: string
  name: string
  description: string
  nodeCount: number
  plugins: string[]
  version: number
}
export type ShadowStudioSkill = {
  skillId: string
  packageId: string
  name: string
  version: string
  digest: string
  description: string
  installationRevision: number
}
export type ShadowStudioPackage = { id: string; digest: string; [key: string]: unknown }
export type ShadowHostedAppKind = 'game' | 'app'
export type ShadowHostedAppVisibility = 'private' | 'community'
export type ShadowHostedAppSource =
  | { type: 'html'; html: string }
  | { type: 'zip'; base64: string; entry?: string }
  | { type: 'workspace'; workspaceId: string; revision: number; path: string; entry?: string }
export type ShadowHostedAppInput = {
  kind: ShadowHostedAppKind
  title: string
  description?: string
  width?: number
  height?: number
  source: ShadowHostedAppSource
}
export type ShadowHostedAppRelease = {
  id: string
  ownerId: string
  kind: ShadowHostedAppKind
  title: string
  description: string
  width: number
  height: number
  entry: string
  visibility: ShadowHostedAppVisibility
  createdAt: string
  revokedAt: string | null
  playPath: string
}
export type ShadowHostedAppQuery = {
  limit?: number
  kind?: ShadowHostedAppKind
  visibility?: ShadowHostedAppVisibility
  signal?: AbortSignal
}
export type ShadowCommunityGame = Pick<
  ShadowHostedAppRelease,
  'title' | 'width' | 'height' | 'playPath'
> & {
  releaseId: string
}
export type ShadowCommunityNoteInput = {
  gameReleaseId?: string | null
  title?: string
  body?: string
  tags?: string[]
  kind?: 'note' | 'devlog' | 'feedback' | 'recruitment'
  visibility?: 'private' | 'public'
  spaceId?: string | null
  conceptId?: string | null
  category?: string | null
  rating?: 1 | 2 | 3 | 4 | 5 | null
  media?: ({ kind: 'image' | 'video' } & Record<string, unknown>)[]
  sourceRefs?: { conceptId: string; versionId: string; objectRef?: Record<string, unknown> }[]
  recruitment?: { roles: string[]; status: 'open' | 'closed'; contactUrl?: string } | null
}
export type ShadowCommunityNote = Omit<ShadowCommunityNoteInput, 'media' | 'gameReleaseId'> & {
  id: string
  authorId: string
  title: string
  body: string
  visibility: 'private' | 'public'
  status: 'draft' | 'published' | 'archived'
  revision: number
  tags: string[]
  sourceRefs: NonNullable<ShadowCommunityNoteInput['sourceRefs']>
  media: ({ id: string; kind: 'image' | 'video' | 'audio' | 'model' } & Record<string, unknown>)[]
  game?: ShadowCommunityGame
  counts: { likes: number; bookmarks: number; comments: number }
  viewer: { liked: boolean; bookmarked: boolean }
  author?: Pick<ShadowCreator, 'id' | 'handle' | 'name' | 'bio'> & Partial<ShadowCreator>
  createdAt?: number
  updatedAt?: number
  publishedAt?: number | null
  shareUrl?: string
}
export type ShadowCommunityPage<T> = {
  items: T[]
  page: { nextCursor: string | null; hasMore?: boolean; total?: number }
}
export type ShadowNoteReportInput = {
  reason: 'spam' | 'unsafe' | 'copyright' | 'other'
  detail?: string
}
export type ShadowNoteReport = Required<ShadowNoteReportInput> & {
  id: string
  noteId: string
  createdAt: number
}
type JoinRequestTarget = {
  serverId: string
  requestId: string
  status: 'pending' | 'approved' | 'rejected'
}
type AccountEvent =
  | {
      kind: 'dm.message' | 'message.mention' | 'message.reply'
      target: {
        type: 'message'
        channelId: string
        messageId: string
        serverId: string | null
        threadId: string | null
      }
    }
  | {
      kind: 'project.invited' | 'project.accepted'
      target: { type: 'projectInvitation'; projectId: string; invitationId: string }
    }
  | { kind: 'friend.requested'; target: { type: 'friendRequest'; requestId: string } }
  | {
      kind: 'server.join_requested' | 'server.join_approved' | 'server.join_rejected'
      target: JoinRequestTarget & { type: 'serverRequest' }
    }
  | {
      kind: 'channel.join_requested' | 'channel.join_approved' | 'channel.join_rejected'
      target: JoinRequestTarget & { type: 'channelRequest'; channelId: string }
    }
  | { kind: 'order.paid' | 'order.shipped'; target: { type: 'order'; orderId: string } }
export type ShadowPlatformNotification = {
  id: string
  read: boolean
  createdAt: string
  actorName: string
  title: string
} & (
  | ({ source: 'account'; preview: string | null } & AccountEvent)
  | {
      source: 'project'
      kind: 'project.mention' | 'project.reply'
      preview: string | null
      target: {
        type: 'project'
        projectId: string
        channelId: string
        channelName: string
        messageId: string
      }
    }
  | {
      source: 'community'
      kind: 'creator.followed'
      preview: null
      target: { type: 'creator'; handle: string }
    }
  | {
      source: 'community'
      kind: 'note.liked' | 'note.commented' | 'comment.replied' | 'note.rated'
      preview: null
      target: { type: 'note'; noteId: string; commentId?: string }
    }
)
export type ShadowNotificationPage = ShadowServicePage<ShadowPlatformNotification> & {
  unreadCount: number
  watermark: string | null
}
export type ShadowNotificationReceipt = { updated: number; unreadCount: number }
export type ShadowProjectAgentState = { status: string; reply: string; activity: string }
export type ShadowProjectPreferences = {
  muted: string[]
  bookmarks: {
    id: string
    projectId: string
    channelId: string
    channelName: string
    authorId: string
    authorName: string
    content: string
    createdAt: string
    savedAt: string
  }[]
}
export type ShadowProjectPoll = {
  id: string
  multiple: boolean
  closed: boolean
  options: { answer: number; text: string; count: number; mine: boolean }[]
}
export type ShadowProjectCapabilities = {
  polls: boolean
  preferences: boolean
  typing: boolean
  voice: boolean
  manage: boolean
  bot: boolean
  transcription: boolean
}
export type ShadowProjectVoice = {
  appId: string
  channel: string
  uid: number
  screenUid: number
  token: string
  screenToken: string
  expires: number
  members: { id: string; name: string; uid: number; screenUid: number }[]
}
