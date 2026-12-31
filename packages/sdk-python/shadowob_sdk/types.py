"""Shadow SDK — typed data models mirroring the TypeScript SDK types."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal, TypedDict


@dataclass
class ShadowApiErrorBody:
    error: str | dict[str, Any]
    code: str | None = None
    required_amount: int | None = None
    balance: int | None = None
    shortfall: int | None = None
    next_action: str | None = None
    params: dict[str, Any] | None = None


@dataclass
class ShadowAddSpaceBotsResult:
    added: list[str] = field(default_factory=list)
    failed: list[dict[str, str]] = field(default_factory=list)


@dataclass
class ShadowMembershipTier:
    id: str
    level: int
    label: str
    capabilities: list[str] = field(default_factory=list)


@dataclass
class ShadowMembership:
    status: str
    tier: ShadowMembershipTier | dict[str, Any]
    level: int
    is_member: bool
    capabilities: list[str] = field(default_factory=list)
    member_since: str | None = None
    invite_code_id: str | None = None


@dataclass
class ShadowUser:
    id: str
    username: str
    email: str | None = None
    display_name: str | None = None
    avatar_url: str | None = None
    is_bot: bool = False
    bot_id: str | None = None
    membership: ShadowMembership | dict[str, Any] | None = None


@dataclass
class ShadowModelProxyModel:
    id: str
    object: str
    created: int
    owned_by: str


@dataclass
class ShadowModelProxyModelsResponse:
    object: str
    data: list[ShadowModelProxyModel | dict[str, Any]] = field(default_factory=list)


@dataclass
class ShadowModelProxyBilling:
    enabled: bool
    currency: str
    model: str
    models: list[str] = field(default_factory=list)
    shrimpMicrosPerCoin: int = 1_000_000
    shrimpPerCny: float = 20
    inputCacheHitCnyPerMillionTokens: float = 0.02
    inputCacheMissCnyPerMillionTokens: float = 1
    outputCnyPerMillionTokens: float = 2
    inputCacheHitShrimpPerMillionTokens: float = 0.4
    inputCacheMissShrimpPerMillionTokens: float = 20
    outputShrimpPerMillionTokens: float = 40


@dataclass
class ShadowServerDesktopLayoutWorkspaceItem:
    id: str
    kind: str
    workspace_node_id: str
    x: float
    y: float
    source: str | None = None
    hidden: bool | None = None


@dataclass
class ShadowServerDesktopLayoutBuiltinAppItem:
    id: str
    kind: str
    builtin_key: str
    title: str
    x: float
    y: float
    hidden: bool | None = None


@dataclass
class ShadowServerDesktopLayoutSpaceAppItem:
    id: str
    kind: str
    app_key: str
    title: str
    x: float
    y: float
    app_id: str | None = None
    icon_url: str | None = None
    hidden: bool | None = None


@dataclass
class ShadowServerDesktopStickyNoteWidget:
    id: str
    kind: str
    x: float
    y: float
    width_cells: int
    height_cells: int
    content: str
    z_index: int | None = None
    rotation: float | None = None
    updated_at: str | None = None


@dataclass
class ShadowServerDesktopChatInputWidget:
    id: str
    kind: str
    x: float
    y: float
    width_cells: int
    height_cells: int
    z_index: int | None = None
    rotation: float | None = None
    default_bot_id: str | None = None
    placeholder: str | None = None
    completion_items: list[str] | None = None
    updated_at: str | None = None


@dataclass
class ShadowServerDesktopTypewriterWidget:
    id: str
    kind: str
    x: float
    y: float
    width_cells: int
    height_cells: int
    content: str
    z_index: int | None = None
    rotation: float | None = None
    speed_ms: int = 160
    pause_ms: int = 1800
    loop: bool = True
    cursor: bool = True
    font_family: str = "handwriting"
    font_size: int = 64
    color: str = "#ffffff"
    text_shadow: str = "soft"
    text_stroke_width: int = 0
    text_stroke_color: str = "#000000"
    updated_at: str | None = None


@dataclass
class ShadowServerDesktopPhotoWidget:
    id: str
    kind: str
    source_type: str
    source: str
    x: float
    y: float
    width_cells: int
    aspect_ratio: float
    rotation: float
    z_index: int | None = None
    title: str | None = None
    workspace_file_name: str | None = None
    updated_at: str | None = None


@dataclass
class ShadowServerDesktopVideoWidget:
    id: str
    kind: str
    provider: str
    x: float
    y: float
    width_cells: int
    height_cells: int
    source: str
    z_index: int | None = None
    rotation: float | None = None
    title: str | None = None
    cover_url: str | None = None
    autoplay: bool | None = None
    muted: bool | None = None
    danmaku: bool | None = None
    show_cover: bool | None = None
    updated_at: str | None = None


@dataclass
class ShadowServerDesktopWebEmbedWidget:
    id: str
    kind: str
    source_type: str
    source: str
    x: float
    y: float
    width_cells: int
    height_cells: int
    z_index: int | None = None
    rotation: float | None = None
    title: str | None = None
    workspace_file_name: str | None = None
    updated_at: str | None = None


@dataclass
class ShadowServerDesktopRemoteWidget:
    id: str
    kind: str
    source_id: str
    x: float
    y: float
    width_cells: int
    height_cells: int
    options: dict[str, str] = field(default_factory=dict)
    z_index: int | None = None
    rotation: float | None = None
    updated_at: str | None = None


@dataclass
class ShadowWidgetDefinition:
    key: str
    title: str
    size: dict[str, Any]
    data: dict[str, Any]
    view: dict[str, Any]
    description: str | None = None
    category: str | None = None
    surfaces: list[str] = field(default_factory=list)
    strings: dict[str, str] = field(default_factory=dict)
    i18n: dict[str, dict[str, str]] = field(default_factory=dict)
    options: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class ShadowWidgetCatalogEntry:
    source_id: str
    provider: dict[str, Any]
    definition: ShadowWidgetDefinition | dict[str, Any]


@dataclass
class ShadowWidgetDataResponse:
    source_id: str
    data: dict[str, Any]
    updated_at: str


@dataclass
class ShadowServerDesktopLayout:
    version: int = 2
    items: list[
        ShadowServerDesktopLayoutWorkspaceItem
        | ShadowServerDesktopLayoutBuiltinAppItem
        | ShadowServerDesktopLayoutSpaceAppItem
        | dict[str, Any]
    ] = field(default_factory=list)
    widgets: list[
        ShadowServerDesktopStickyNoteWidget
        | ShadowServerDesktopChatInputWidget
        | ShadowServerDesktopTypewriterWidget
        | ShadowServerDesktopPhotoWidget
        | ShadowServerDesktopVideoWidget
        | ShadowServerDesktopWebEmbedWidget
        | ShadowServerDesktopRemoteWidget
        | dict[str, Any]
    ] = field(default_factory=list)


@dataclass
class ShadowServer:
    id: str
    name: str
    slug: str
    description: str | None = None
    icon_url: str | None = None
    banner_url: str | None = None
    wallpaper_type: str | None = None
    wallpaper_url: str | None = None
    wallpaper_workspace_file_id: str | None = None
    wallpaper_interactive: bool = False
    wallpaper_updated_at: str | None = None
    desktop_layout: ShadowServerDesktopLayout | dict[str, Any] | None = None
    is_public: bool = False


@dataclass
class ShadowChannelLastMessageAuthor:
    id: str
    username: str
    display_name: str | None = None


@dataclass
class ShadowChannelLastMessagePreview:
    id: str
    content: str
    created_at: str
    attachment_count: int = 0
    author: ShadowChannelLastMessageAuthor | None = None


@dataclass
class ShadowChannelMemberPreview:
    id: str
    username: str
    display_name: str | None = None
    avatar_url: str | None = None
    status: str | None = None
    last_spoke_at: str | None = None


@dataclass
class ShadowChannel:
    id: str
    name: str
    type: str
    server_id: str
    description: str | None = None
    last_message_at: str | None = None
    last_message_preview: ShadowChannelLastMessagePreview | None = None
    member_previews: list[ShadowChannelMemberPreview | dict[str, Any]] = field(
        default_factory=list
    )
    position: int | None = None
    is_private: bool | None = None
    is_member: bool | None = None


@dataclass
class ShadowChannelPolicy:
    listen: bool
    reply: bool
    mention_only: bool
    config: dict[str, Any] = field(default_factory=dict)


@dataclass
class ShadowRemoteChannel:
    id: str
    name: str
    type: str
    kind: str
    route_type: Literal["channel"]
    policy: ShadowChannelPolicy | dict[str, Any]
    topic: str | None = None
    is_private: bool | None = None


@dataclass
class ShadowRemoteServer:
    id: str
    name: str
    default_policy: ShadowChannelPolicy | dict[str, Any]
    channels: list[ShadowRemoteChannel | dict[str, Any]] = field(default_factory=list)
    slug: str | None = None
    icon_url: str | None = None


@dataclass
class ShadowRemoteConfig:
    bot_id: str
    bot_user_id: str
    servers: list[ShadowRemoteServer | dict[str, Any]] = field(default_factory=list)
    owner_id: str | None = None
    bot_mode: str | None = None
    allowed_server_ids: list[str] = field(default_factory=list)
    active_tenant_ids: list[str] = field(default_factory=list)
    allowed_trigger_user_ids: list[str] = field(default_factory=list)
    slash_commands: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class ShadowChannelAccess:
    channel: ShadowChannel
    is_server_member: bool
    is_channel_member: bool
    can_manage: bool
    can_access: bool
    requires_approval: bool
    join_request_status: str | None = None
    join_request_id: str | None = None


@dataclass
class ShadowVoiceParticipant:
    id: str
    channel_id: str
    user_id: str
    uid: int
    screen_uid: int
    username: str
    display_name: str | None = None
    avatar_url: str | None = None
    is_bot: bool = False
    is_muted: bool = False
    is_deafened: bool = False
    is_speaking: bool = False
    is_screen_sharing: bool = False
    joined_at: str | None = None
    updated_at: str | None = None
    client_id: str | None = None


@dataclass
class ShadowVoiceCredentials:
    app_id: str
    channel_id: str
    agora_channel_name: str
    uid: int
    screen_uid: int
    token: str | None = None
    screen_token: str | None = None
    expires_at: str | None = None


@dataclass
class ShadowVoiceState:
    channel_id: str
    agora_channel_name: str
    participants: list[ShadowVoiceParticipant | dict[str, Any]] = field(default_factory=list)
    participant_count: int = 0
    empty_since: str | None = None
    grace_ends_at: str | None = None


@dataclass
class ShadowVoicePolicy:
    bot_id: str
    channel_id: str
    listen: bool = True
    auto_join: bool = False
    consume_audio: bool = True
    consume_screen_share: bool = True
    screenshot_interval_seconds: int | None = None


@dataclass
class ShadowServerAccess:
    server: ShadowServer
    is_member: bool
    can_manage: bool
    can_access: bool
    requires_approval: bool
    join_request_status: str | None = None
    join_request_id: str | None = None


@dataclass
class ShadowAttachment:
    id: str
    filename: str
    url: str
    content_type: str
    size: int
    width: int | None = None
    height: int | None = None
    workspace_node_id: str | None = None
    kind: str | None = None
    duration_ms: int | None = None
    audio_codec: str | None = None
    audio_container: str | None = None
    waveform_peaks: list[int] | None = None
    waveform_version: int | None = None
    transcript: dict | None = None
    playback: dict | None = None


@dataclass
class ShadowSignedMediaUrl:
    url: str
    expires_at: str


@dataclass
class ShadowSpaceAppActorProfile:
    id: str | None = None
    username: str | None = None
    display_name: str | None = None
    avatar_url: str | None = None


@dataclass
class ShadowSpaceAppActor:
    kind: str | None = None
    user_id: str | None = None
    bot_id: str | None = None
    owner_id: str | None = None
    profile: ShadowSpaceAppActorProfile | dict[str, Any] | None = None


@dataclass
class ShadowSpaceAppBotContext:
    bot_id: str
    user_id: str
    username: str | None = None
    display_name: str | None = None
    description: str | None = None
    avatar_url: str | None = None
    owner_id: str | None = None
    status: str | None = None
    bot_status: str | None = None


@dataclass
class ShadowSpaceAppResourceContext:
    bots: list[ShadowSpaceAppBotContext] | None = None


@dataclass
class ShadowSpaceAppCommandContext:
    protocol: str
    server_id: str
    space_app_id: str
    app_key: str
    actor: ShadowSpaceAppActor | dict[str, Any]
    command: str | None = None
    channel_id: str | None = None
    resources: ShadowSpaceAppResourceContext | dict[str, Any] | None = None
    permission: str | None = None
    action: str | None = None
    data_class: str | None = None


@dataclass
class ShadowSpaceAppTokenIntrospection:
    active: bool
    token_type: str | None = None
    iss: str | None = None
    aud: str | None = None
    sub: str | None = None
    scope: str | None = None
    client_id: str | None = None
    exp: int | None = None
    iat: int | None = None
    shadow: ShadowSpaceAppCommandContext | dict[str, Any] | None = None


@dataclass
class ShadowSpaceAppCommandApproval:
    app_key: str
    app_name: str
    command_name: str
    command_title: str
    permission: str
    action: str
    data_class: str
    actor_kind: str
    subject_kind: str
    approval_mode: str
    reason: str
    command_description: str | None = None
    bot_id: str | None = None


@dataclass
class ShadowSpaceAppCommandConsent:
    id: str
    space_app_id: str
    app_key: str
    command: str
    permission: str
    subject_kind: str
    subject_user_id: str | None = None
    bot_id: str | None = None
    expires_at: str | None = None


@dataclass
class ShadowSpaceAppMobileNavigationCapsule:
    background_color: str | None = None
    foreground_color: str | None = None
    border_color: str | None = None


@dataclass
class ShadowSpaceAppMobileNavigationConfig:
    mode: str | None = None
    capsule: ShadowSpaceAppMobileNavigationCapsule | dict[str, Any] | None = None


@dataclass
class ShadowSpaceAppMobileConfig:
    navigation: ShadowSpaceAppMobileNavigationConfig | dict[str, Any] | None = None


@dataclass
class ShadowSpaceAppLaunchContext:
    server_id: str
    space_app_id: str
    app_key: str
    iframe_entry: str | None
    allowed_origins: list[str] = field(default_factory=list)
    launch_token: str = ""
    event_stream_path: str = ""
    expires_in: int = 0
    mobile: ShadowSpaceAppMobileConfig | dict[str, Any] | None = None


@dataclass
class ShadowMessageMention:
    kind: str
    target_id: str
    token: str
    label: str
    source_token: str | None = None
    range: dict[str, int] | None = None
    server_id: str | None = None
    server_slug: str | None = None
    server_name: str | None = None
    channel_id: str | None = None
    channel_name: str | None = None
    app_id: str | None = None
    app_key: str | None = None
    app_name: str | None = None
    icon_url: str | None = None
    user_id: str | None = None
    username: str | None = None
    display_name: str | None = None
    avatar_url: str | None = None
    is_bot: bool | None = None
    is_private: bool | None = None


@dataclass
class ShadowMessageCopilotContext:
    app_key: str
    space_app_id: str | None = None
    app_id: str | None = None
    app_name: str | None = None
    server_id: str | None = None
    server_slug: str | None = None
    channel_id: str | None = None
    channel_kind: str | None = None
    kind: str = "space_app_copilot"

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "kind": self.kind,
            "appKey": self.app_key,
        }
        optional = {
            "spaceAppId": self.space_app_id,
            "appId": self.app_id,
            "appName": self.app_name,
            "serverId": self.server_id,
            "serverSlug": self.server_slug,
            "channelId": self.channel_id,
            "channelKind": self.channel_kind,
        }
        payload.update({key: value for key, value in optional.items() if value is not None})
        return payload

    def to_metadata(self) -> dict[str, Any]:
        return {"copilotContext": self.to_dict()}


@dataclass
class ShadowMessageAgentChainMetadata:
    agent_id: str
    depth: int
    participants: list[str] = field(default_factory=list)
    started_at: int | str | None = None
    root_message_id: str | None = None

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "agentId": self.agent_id,
            "depth": self.depth,
            "participants": self.participants,
        }
        optional = {
            "startedAt": self.started_at,
            "rootMessageId": self.root_message_id,
        }
        payload.update({key: value for key, value in optional.items() if value is not None})
        return payload

    def to_metadata(self) -> dict[str, Any]:
        return {"agentChain": self.to_dict()}


@dataclass
class ShadowMentionSuggestion:
    id: str
    kind: str
    target_id: str
    token: str
    label: str
    description: str | None = None
    server_id: str | None = None
    server_slug: str | None = None
    server_name: str | None = None
    channel_id: str | None = None
    channel_name: str | None = None
    app_id: str | None = None
    app_key: str | None = None
    app_name: str | None = None
    icon_url: str | None = None
    user_id: str | None = None
    username: str | None = None
    display_name: str | None = None
    avatar_url: str | None = None
    is_bot: bool | None = None
    is_private: bool | None = None


@dataclass
class ShadowMessage:
    id: str
    content: str
    channel_id: str
    author_id: str
    created_at: str
    updated_at: str
    thread_id: str | None = None
    reply_to_id: str | None = None
    is_pinned: bool = False
    author: dict[str, Any] | None = None
    attachments: list[dict[str, Any] | ShadowAttachment] = field(default_factory=list)
    metadata: dict[str, Any] | None = None


@dataclass
class ShadowCreatePollInput:
    question: str
    answers: list[str | dict[str, Any]]
    allow_multiselect: bool = False
    duration_hours: int = 24
    layout_type: int = 1


@dataclass
class ShadowPollVoteInput:
    option_ids: list[str] | None = None
    answer_ids: list[int] | None = None


@dataclass
class ShadowPollOptionSummary:
    id: str
    answer_id: int
    text: str
    vote_count: int
    voted_by_viewer: bool
    emoji: str | None = None


@dataclass
class ShadowMessagePollSummary:
    id: str
    message_id: str
    channel_id: str
    creator_id: str
    question: str
    allow_multiselect: bool
    status: str
    layout_type: int
    expires_at: str
    is_expired: bool
    is_finalized: bool
    total_votes: int
    viewer_option_ids: list[str] = field(default_factory=list)
    viewer_answer_ids: list[int] = field(default_factory=list)
    options: list[ShadowPollOptionSummary | dict[str, Any]] = field(default_factory=list)
    server_id: str | None = None
    finalized_at: str | None = None
    created_at: str | None = None
    updated_at: str | None = None


@dataclass
class ShadowInteractiveActionInput:
    block_id: str
    action_id: str
    value: str | None = None
    label: str | None = None
    values: dict[str, str] | None = None


@dataclass
class ShadowThread:
    id: str
    name: str
    channel_id: str
    parent_message_id: str
    created_at: str


@dataclass
class ShadowMemberCreator:
    uid: str
    nickname: str
    username: str | None = None
    display_name: str | None = None
    avatar_url: str | None = None


@dataclass
class ShadowMember:
    user_id: str
    server_id: str
    role: str
    is_bot: bool | None = None
    uid: str | None = None
    nickname: str | None = None
    avatar: str | None = None
    status: str | None = None
    membership_tier: str | None = None
    membership_level: int | None = None
    is_member: bool | None = None
    total_online_seconds: int | None = None
    bot_tag: str | None = None
    creator: ShadowMemberCreator | dict[str, Any] | None = None
    user: ShadowUser | None = None


@dataclass
class ShadowInviteCode:
    id: str
    code: str
    created_by: str
    is_active: bool
    created_at: str
    used_by: str | None = None
    used_at: str | None = None
    note: str | None = None


@dataclass
class ShadowSlashCommand:
    name: str
    description: str | None = None
    aliases: list[str] = field(default_factory=list)
    pack_id: str | None = None
    source_path: str | None = None
    interaction: dict[str, Any] | None = None


@dataclass
class ShadowChannelSlashCommand(ShadowSlashCommand):
    bot_id: str = ""
    bot_user_id: str = ""
    bot_username: str = ""
    bot_display_name: str | None = None


@dataclass
class ShadowUsageProviderSnapshot:
    provider: str
    amount_usd: float | None = None
    usage_label: str | None = None
    raw: str | None = None
    input_tokens: int | None = None
    output_tokens: int | None = None
    total_tokens: int | None = None


@dataclass
class ShadowBotUsageSnapshotInput:
    source: str | None = None
    model: str | None = None
    total_usd: float | None = None
    input_tokens: int | None = None
    output_tokens: int | None = None
    cache_read_tokens: int | None = None
    cache_write_tokens: int | None = None
    total_tokens: int | None = None
    providers: list[dict[str, Any] | ShadowUsageProviderSnapshot] = field(default_factory=list)
    raw: dict[str, Any] | None = None
    generated_at: str | None = None


@dataclass
class ShadowFriendship:
    id: str
    user_id: str
    friend_id: str
    status: str
    created_at: str
    user: ShadowUser | None = None
    friend: ShadowUser | None = None


@dataclass
class ShadowShop:
    id: str
    name: str
    is_enabled: bool
    scope_kind: str | None = None
    server_id: str | None = None
    owner_user_id: str | None = None
    visibility: str | None = None
    description: str | None = None


@dataclass
class ShadowCommerceProductContext:
    product: dict[str, Any]
    shop: dict[str, Any]
    server: dict[str, Any] | None = None
    provider: dict[str, Any] | None = None
    bot: dict[str, Any] | None = None
    offer: dict[str, Any] | None = None
    fulfillment: dict[str, Any] = field(default_factory=dict)
    refund: dict[str, Any] = field(default_factory=dict)
    credit: dict[str, Any] = field(default_factory=dict)
    links: dict[str, Any] = field(default_factory=dict)


@dataclass
class ShadowEntitlementProvisioning:
    status: str
    code: str
    provisioned_at: str | None = None
    checked_at: str | None = None
    resource_type: str | None = None
    resource_id: str | None = None
    capability: str | None = None


@dataclass
class ShadowEntitlement:
    id: str
    user_id: str
    resource_type: str
    resource_id: str
    capability: str
    status: str
    is_active: bool
    server_id: str | None = None
    shop_id: str | None = None
    order_id: str | None = None
    product_id: str | None = None
    offer_id: str | None = None
    scope_kind: str | None = None
    starts_at: str | None = None
    expires_at: str | None = None
    next_renewal_at: str | None = None
    cancelled_at: str | None = None
    revoked_at: str | None = None
    metadata: dict[str, Any] | None = None
    created_at: str | None = None
    updated_at: str | None = None
    shop: dict[str, Any] | None = None
    product: dict[str, Any] | None = None
    offer: dict[str, Any] | None = None
    paid_file: dict[str, Any] | None = None
    buyer: dict[str, Any] | None = None
    order: dict[str, Any] | None = None
    fulfillment_jobs: list[dict[str, Any]] | None = None


@dataclass
class ShadowCommunityAssetDefinition:
    id: str
    issuer_kind: str
    asset_type: str
    name: str
    giftable: bool
    transferable: bool
    consumable: bool
    revocable: bool
    status: str
    issuer_id: str | None = None
    shop_id: str | None = None
    description: str | None = None
    image_url: str | None = None
    expires_after_days: int | None = None
    metadata: dict[str, Any] | None = None
    created_at: str | None = None
    updated_at: str | None = None


@dataclass
class ShadowCommunityAssetGrant:
    id: str
    definition_id: str
    owner_user_id: str
    source_kind: str
    quantity: int
    remaining_quantity: int
    status: str
    source_id: str | None = None
    expires_at: str | None = None
    metadata: dict[str, Any] | None = None
    created_at: str | None = None
    updated_at: str | None = None


@dataclass
class ShadowCommunityAsset:
    grant: ShadowCommunityAssetGrant | dict[str, Any]
    definition: ShadowCommunityAssetDefinition | dict[str, Any]


@dataclass
class ShadowSettlementLine:
    id: str
    seller_user_id: str
    source_type: str
    source_id: str
    gross_amount: int
    platform_fee: int
    net_amount: int
    status: str
    shop_id: str | None = None
    available_at: str | None = None
    settled_at: str | None = None
    created_at: str | None = None
    updated_at: str | None = None


@dataclass
class ShadowOAuthCommerceEntitlementSummary:
    id: str
    status: str
    capability: str
    resource_type: str
    resource_id: str
    product_id: str | None = None
    shop_id: str | None = None
    order_id: str | None = None
    offer_id: str | None = None
    expires_at: str | None = None


@dataclass
class ShadowOAuthCommerceEntitlementAccess:
    allowed: bool
    status: str
    resource_type: str
    resource_id: str
    capability: str
    app: dict[str, Any]
    reason_code: str | None = None
    entitlement: ShadowOAuthCommerceEntitlementSummary | dict[str, Any] | None = None


@dataclass
class ShadowOAuthCommerceEntitlementRedemption:
    app_id: str
    resource_type: str
    resource_id: str
    capability: str
    idempotency_key: str
    redeemed_at: str
    metadata: dict[str, str | int | float | bool | None] | None = None


@dataclass
class ShadowOAuthCommerceEntitlementRedeemResult:
    redeemed: bool
    resource_type: str
    resource_id: str
    capability: str
    app: dict[str, Any]
    entitlement: ShadowOAuthCommerceEntitlementSummary | dict[str, Any]
    redemption: ShadowOAuthCommerceEntitlementRedemption | dict[str, Any]


@dataclass
class ShadowPaidFileOpenResult:
    grant: dict[str, Any]
    viewer_url: str
    grant_token: str | None = None


@dataclass
class ShadowProductMedia:
    url: str
    id: str | None = None
    type: str | None = None
    thumbnail_url: str | None = None
    position: int | None = None


@dataclass
class ShadowProductSku:
    id: str
    spec_values: list[str]
    price: int
    stock: int
    image_url: str | None = None
    sku_code: str | None = None
    is_active: bool | None = None


@dataclass
class ShadowProductEntitlementConfig:
    resource_type: str | None = None
    resource_id: str | None = None
    capability: str | None = None
    duration_seconds: int | None = None
    renewal_period_seconds: int | None = None
    privilege_description: str | None = None


@dataclass
class ShadowProduct:
    id: str
    shop_id: str
    name: str
    price: float
    currency: str
    stock: int
    status: str
    images: list[str]
    created_at: str
    category_id: str | None = None
    description: str | None = None
    billing_mode: str | None = None


@dataclass
class ShadowOrder:
    id: str
    shop_id: str
    buyer_id: str
    status: str
    total_amount: float
    currency: str
    items: list[dict[str, Any]]
    created_at: str


class ShadowSandboxJob(TypedDict):
    """Queue and output deadlines apply independently from the execution timeout."""

    id: str
    task: Literal["text-stats", "node", "python"]
    status: Literal["queued", "running", "succeeded", "failed", "cancelled", "timed_out"]
    timeoutSeconds: int
    workspace: dict[str, Any] | None
    writeStatus: Literal["saved", "conflict", "limit", "missing", "storage_error"] | None
    createdAt: str
    queueUntil: str | None
    startedAt: str | None
    deadlineAt: str | None
    completedAt: str | None
    cancelRequestedAt: str | None
    artifactExpiresAt: str | None


ShadowStudioComputerAccess = Literal["isolated", "workspace", "desktop"]


class _StudioPause(TypedDict, total=False):
    paused: bool
    standby: bool


class ShadowStudioComputerBot(_StudioPause):
    """A single Studio Bot's binding, access mode and lease readiness."""

    projectId: str
    botId: str
    computerAccess: ShadowStudioComputerAccess
    ready: bool


class ShadowDevelopmentDrive(TypedDict):
    """Owner-visible counters for /projects. Contains no key or storage location."""
    capacityMiB: int
    usedBytes: int
    entries: int
    maxEntries: int
    savedAt: str | None
    extendedLogins: bool
    pending: bool


class ShadowWorkstation(TypedDict, total=False):
    generation: int
    desired: str
    status: str
    issue: str | None
    ready: bool
    spec: dict[str, int]
    lastSyncAt: str | None
    lastActiveAt: str | None
    drive: ShadowDevelopmentDrive


class ShadowManagedComputer(TypedDict):
    id: str
    workspace: dict[str, Any]
    jobs: list[dict[str, Any]]
    agentEnabled: bool
    studioBots: list[ShadowStudioComputerBot]
    hosting: dict[str, Any] | None
    runtime: ShadowWorkstation | None
    appGeneration: int
    app: dict[str, Any] | None


_ReleaseSource = TypedDict("_ReleaseSource", {"from": int}, total=False)


class ShadowApplicationRelease(_ReleaseSource):
    version: int
    revision: int
    entry: str
    include: list[str]
    createdAt: str


class ShadowApplicationReceipt(TypedDict):
    id: str
    generation: int
    replayed: bool


class ShadowComputerApplication(TypedDict):
    id: str
    computerId: str
    name: str
    sourceName: str
    source: bool
    generation: int
    version: int
    phase: Literal["online", "offline", "publishing", "stopping", "deleting", "failed"]
    serving: bool
    scope: Literal["private", "project", "public"]
    projectId: str | None
    active: ShadowApplicationRelease | None
    pending: ShadowApplicationRelease | None
    history: list[ShadowApplicationRelease]
    issue: str | None
    envKeys: list[str]
    domain: str
    origin: str
    customDomain: dict[str, str | None] | None
    createdAt: str


class ShadowApplicationPage(TypedDict):
    settings: dict[str, bool]
    items: list[ShadowComputerApplication]
    total: int


class ShadowApplicationLaunch(TypedDict):
    origin: str
    ticket: str | None


class ShadowApplicationLogs(TypedDict):
    generation: int
    version: int
    output: str
    private: bool
    issue: str | None


class _AppCapabilities(TypedDict, total=False):
    appLibrary: bool


class ShadowComputerControl(_AppCapabilities):
    canAgent: bool
    canLaunch: bool
    canPublish: bool
    canAccess: bool
    canRunCode: bool
    canHost: bool
    releases: list[str]
    usage: dict[str, Any]
    computers: list[ShadowManagedComputer]


class ShadowComputerControlPage(ShadowComputerControl):
    next: str | None
