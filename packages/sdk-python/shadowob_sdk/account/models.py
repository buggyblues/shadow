from __future__ import annotations

from typing import (
    Any,
    Literal,
    TypedDict,
    get_args,
)
from ..types import ShadowStudioComputerAccess


class ShadowCreator(TypedDict):
    id: str
    name: str
    handle: str
    bio: str
    tags: list[str]
    links: list[dict[str, str]]
    avatarUrl: str | None
    createdAt: float
    updatedAt: float


ShadowSignInProvider = Literal["google", "github"]


class ShadowSignInMethods(TypedDict):
    issuer: str
    providers: list[ShadowSignInProvider]
    linked: list[ShadowSignInProvider]


class ShadowSignInResult(TypedDict):
    returnTo: str
    linked: bool


class ShadowAccountSession(TypedDict):
    user: ShadowCreator
    expiresAt: float
    emailVerified: bool


class ShadowCloudGrants(TypedDict):
    workspaces: bool
    sandbox: bool
    code: bool
    computers: bool
    launch: bool
    apps: bool
    harness: bool


class ShadowAccountPermissions(TypedDict):
    role: Literal["member", "curator", "admin"]
    grants: ShadowCloudGrants
    computerWorkerOnline: bool


class ShadowProjectServices(TypedDict):
    projectId: str
    name: str
    role: Literal["owner", "editor", "viewer"]
    spaceId: str | None
    unread: int
    computerId: str | None
    workspaceId: str | None


class ShadowHostingKey(TypedDict):
    kind: Literal["apiKey"]
    label: str
    vendor: Literal["deepseek", "openai"]
    billing: Literal["account", "team"]


class ShadowHostingRequired(TypedDict):
    kind: Literal["required"]


class ShadowPersonalPlan(TypedDict):
    kind: Literal["subscription"]
    label: str
    vendor: Literal["chatgpt"]
    billing: Literal["account"]


ShadowHostingAuthorization = ShadowHostingKey | ShadowHostingRequired | ShadowPersonalPlan


class ShadowPrivateHomeReceipt(TypedDict):
    generation: int
    enabled: bool


class ShadowPrivateHome(ShadowPrivateHomeReceipt):
    available: bool
    canChange: bool
    hasData: bool
    savedAt: int | None


class ShadowPrivateHomeChange(TypedDict):
    generation: int
    action: Literal["retain", "forget"]


class ShadowNativeHostingTarget(TypedDict):
    authorization: ShadowHostingAuthorization
    computerId: str
    label: str
    revision: int
    activeBots: int
    computerAccess: bool
    provider: Literal["opencode", "codex", "claude"]
    profile: str
    version: str
    model: str


class ShadowNativeHostingTargets(TypedDict):
    targets: list[ShadowNativeHostingTarget]


class ShadowNativeBotDefinition(TypedDict):
    """The native Bot's name and avatar key, e.g. body='cloud'."""

    name: str
    body: str


class _NativeHostedBotRequest(TypedDict):
    profile: str
    intent: str
    bot: ShadowNativeBotDefinition
    computerId: str
    revision: int


class ShadowNativeHostedBotInput(_NativeHostedBotRequest, total=False):
    """Omit access to stay isolated. Workspace and desktop require explicit owner consent."""

    computerAccess: ShadowStudioComputerAccess


class ShadowNativeReauthorization(TypedDict):
    intent: str
    computerId: str
    botId: str
    generation: int
    profile: str


class ShadowNativeHostedBot(TypedDict):
    botId: str


class ShadowNativeUsage(TypedDict):
    """Internal credits in integer millionths. Holds are excluded from totalMicros."""

    unit: Literal["credit"]
    intervals: int
    active: bool
    reservedMs: str
    computeMicros: str
    settled: int
    limited: int
    rejected: int
    uncertain: int
    pending: int
    inputTokens: str
    outputTokens: str
    modelMicros: str
    heldMicros: str
    monthCommittedMicros: str
    modelBudgetMicros: str | None
    maxRequestMicros: str | None
    totalMicros: str


class ShadowNativeRelease(TypedDict):
    revision: int
    releaseId: str
    createdAt: str


class ShadowNativeBotState(ShadowNativeHostedBot):
    modelAuthorized: bool
    standby: bool
    provider: Literal["opencode", "codex", "claude"]
    version: str
    model: str
    releaseId: str
    revision: int
    generation: int
    desired: Literal["running", "draining", "stopped"]
    phase: Literal["starting", "ready", "draining", "stopped", "failed"]
    ready: bool
    canStart: bool
    releases: list[str]
    revisions: list[ShadowNativeRelease]
    usage: ShadowNativeUsage


class _NativeIntent(TypedDict):
    intent: str
    generation: int


class _NativeTransition(_NativeIntent):
    action: Literal["drain", "start"]


class _NativePublish(_NativeIntent):
    action: Literal["publish"]
    releaseId: str


class _NativeRollback(_NativeIntent):
    action: Literal["rollback"]
    revision: int


ShadowNativeBotChange = _NativeTransition | _NativePublish | _NativeRollback


class ShadowNativeBotReceipt(ShadowNativeHostedBot):
    operationId: str
    generation: int
    revision: int


class ShadowProjectMessage(TypedDict):
    id: str
    authorId: str
    name: str
    content: str
    createdAt: str


class ShadowProjectMember(TypedDict):
    userId: str
    name: str
    avatarUrl: str | None
    role: Literal["owner", "editor", "viewer"]


class ShadowProjectMembers(TypedDict):
    items: list[ShadowProjectMember]
    nextCursor: str | None


class ShadowProjectChannel(TypedDict):
    id: str
    name: str
    topic: str | None
    position: int
    isDefault: bool
    unread: int
    lastMessageAt: str | None


class ShadowProjectChannels(TypedDict):
    items: list[ShadowProjectChannel]
    defaultChannelId: Literal["general"]
    canManage: bool


class ShadowProjectChannelChanges(TypedDict, total=False):
    name: str
    topic: str | None


class _PageReference(TypedDict):
    pageId: str


class ShadowProjectReference(_PageReference, total=False):
    nodeId: str


ShadowProjectEmoji = Literal["👍", "❤️", "🎉", "👀", "😂", "✅", "🔥", "🙏"]
SHADOW_PROJECT_EMOJI = get_args(ShadowProjectEmoji)
SHADOW_PROJECT_ATTACHMENT_MAX_BYTES = 16 * 1024 * 1024


class ShadowProjectAttachment(TypedDict):
    id: str
    filename: str
    contentType: str
    size: int


class ShadowProjectReaction(TypedDict):
    emoji: ShadowProjectEmoji
    count: int
    mine: bool


class ShadowProjectMention(TypedDict):
    userId: str
    name: str


class ShadowProjectChannelMessage(ShadowProjectMessage):
    channelId: str
    revision: int
    editedAt: str | None
    deleted: bool
    isPinned: bool
    threadRootId: str
    replyCount: int
    attachments: list[ShadowProjectAttachment]
    replyToId: str | None
    mentionUserIds: list[str]
    mentions: list[ShadowProjectMention]
    reference: ShadowProjectReference | None
    reactions: list[ShadowProjectReaction]


class ShadowProjectMessagePage(TypedDict):
    items: list[ShadowProjectChannelMessage]
    nextCursor: str | None
    nextAfter: str | None


class _Notification(TypedDict):
    id: str
    read: bool
    createdAt: str
    actorName: str
    title: str


class _ProjectTarget(TypedDict):
    type: Literal["project"]
    projectId: str
    channelId: str
    channelName: str
    messageId: str


class _CreatorTarget(TypedDict):
    type: Literal["creator"]
    handle: str


class _NoteTarget(TypedDict):
    type: Literal["note"]
    noteId: str


class _NoteLink(_NoteTarget, total=False):
    commentId: str


class _ProjectNotification(_Notification):
    source: Literal["project"]
    kind: Literal["project.mention", "project.reply"]
    preview: str | None
    target: _ProjectTarget


class _CreatorNotification(_Notification):
    source: Literal["community"]
    kind: Literal["creator.followed"]
    preview: None
    target: _CreatorTarget


class _NoteNotification(_Notification):
    source: Literal["community"]
    kind: Literal["note.liked", "note.commented", "comment.replied", "note.rated"]
    preview: None
    target: _NoteLink


class _MessageTarget(TypedDict):
    type: Literal["message"]
    channelId: str
    messageId: str
    serverId: str | None
    threadId: str | None


class _FriendTarget(TypedDict):
    type: Literal["friendRequest"]
    requestId: str


class _JoinRequestTarget(TypedDict):
    serverId: str
    requestId: str
    status: Literal["pending", "approved", "rejected"]


class _ServerRequestTarget(_JoinRequestTarget):
    type: Literal["serverRequest"]


class _ChannelRequestTarget(_JoinRequestTarget):
    type: Literal["channelRequest"]
    channelId: str


class _OrderTarget(TypedDict):
    type: Literal["order"]
    orderId: str


class _AccountNotification(_Notification):
    source: Literal["account"]
    preview: str | None


class _MessageNotification(_AccountNotification):
    kind: Literal["dm.message", "message.mention", "message.reply"]
    target: _MessageTarget


class _InvitationTarget(TypedDict):
    type: Literal["projectInvitation"]
    projectId: str
    invitationId: str


class _InvitationNotification(_AccountNotification):
    kind: Literal["project.invited", "project.accepted"]
    target: _InvitationTarget


class _FriendNotification(_AccountNotification):
    kind: Literal["friend.requested"]
    target: _FriendTarget


class _ServerRequestNotification(_AccountNotification):
    kind: Literal["server.join_requested", "server.join_approved", "server.join_rejected"]
    target: _ServerRequestTarget


class _ChannelRequestNotification(_AccountNotification):
    kind: Literal["channel.join_requested", "channel.join_approved", "channel.join_rejected"]
    target: _ChannelRequestTarget


class _OrderNotification(_AccountNotification):
    kind: Literal["order.paid", "order.shipped"]
    target: _OrderTarget


ShadowPlatformNotification = (
    _ProjectNotification | _CreatorNotification | _NoteNotification
    | _InvitationNotification | _MessageNotification | _FriendNotification | _ServerRequestNotification
    | _ChannelRequestNotification | _OrderNotification
)


class ShadowNotificationPage(TypedDict):
    items: list[ShadowPlatformNotification]
    nextCursor: str | None
    unreadCount: int
    watermark: str | None


class ShadowNotificationReceipt(TypedDict):
    updated: int
    unreadCount: int


class _Projects(TypedDict):
    items: list[ShadowProjectServices]
    nextCursor: str | None


class ShadowProjectDirectory(_Projects, total=False):
    selected: ShadowProjectServices | None


HostedAppKind = Literal["game", "app"]
HostedVisibility = Literal["private", "community"]
ReportReason = Literal["spam", "unsafe", "copyright", "other"]


class HostedHtml(TypedDict):
    type: Literal["html"]
    html: str


class _HostedEntry(TypedDict, total=False):
    entry: str


class HostedZip(_HostedEntry):
    type: Literal["zip"]
    base64: str


class HostedWorkspace(_HostedEntry):
    type: Literal["workspace"]
    workspaceId: str
    revision: int
    path: str


ShadowHostedAppSource = HostedHtml | HostedZip | HostedWorkspace


class _ReleaseMetadata(TypedDict, total=False):
    width: int
    height: int
    description: str


class ShadowHostedAppInput(_ReleaseMetadata):
    kind: HostedAppKind
    title: str
    source: ShadowHostedAppSource


class _Viewport(TypedDict):
    title: str
    width: int
    height: int
    playPath: str


class ShadowCommunityGame(_Viewport):
    releaseId: str


class ShadowHostedAppRelease(_Viewport):
    id: str
    kind: HostedAppKind
    ownerId: str
    description: str
    entry: str
    visibility: HostedVisibility
    createdAt: str
    revokedAt: str | None


class ShadowHostedAppPage(TypedDict):
    items: list[ShadowHostedAppRelease]
    nextCursor: str | None


class ShadowCommunityNoteInput(TypedDict, total=False):
    title: str
    body: str
    visibility: Literal["private", "public"]
    gameReleaseId: str | None
    kind: Literal["note", "devlog", "feedback", "recruitment"]
    spaceId: str | None
    conceptId: str | None
    tags: list[str]
    rating: int | None
    category: str | None
    media: list[dict[str, Any]]
    sourceRefs: list[dict[str, Any]]
    recruitment: dict[str, Any] | None


class _NoteExtras(TypedDict, total=False):
    game: ShadowCommunityGame
    author: ShadowCreator
    shareUrl: str


class ShadowCommunityNote(_NoteExtras):
    id: str
    authorId: str
    title: str
    body: str
    visibility: str
    status: str
    revision: int
    tags: list[str]
    counts: dict[str, int]
    viewer: dict[str, bool]


class _CursorPage(TypedDict):
    nextCursor: str | None


class ShadowCommunityPage(TypedDict):
    items: list[ShadowCommunityNote]
    page: _CursorPage


class ShadowNoteReport(TypedDict):
    id: str
    noteId: str
    reason: ReportReason
    detail: str
    createdAt: float


class ShadowNoteReportPage(TypedDict):
    items: list[ShadowNoteReport]
    page: _CursorPage
