import business from '../../contracts/account-business.v1.json' with { type: 'json' }

// The edge mounts these Hono routes before Fastify. The server's contract
// test checks the list against actual HTTP registrations in apps/server.
type Shape = Record<string, unknown>
const str = { type: 'string' },
  id = { type: 'string', format: 'uuid' },
  num = { type: 'number' },
  bool = { type: 'boolean' }
const maybe = (schema: Shape) => ({ anyOf: [schema, { type: 'null' }] })
const array = (items: Shape) => ({ type: 'array', items })
const object = (properties: Shape, required = Object.keys(properties)) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})
const page = (schema: Shape) => object({ items: array(schema), nextCursor: maybe(str) })
const profile = {
  name: str,
  handle: str,
  bio: str,
  tags: array(str),
  links: array(object({ label: str, url: str })),
  avatarUrl: maybe(str),
}
const creator = object({ ...profile, id, createdAt: num, updatedAt: num })
const device = object({ id, current: bool, userAgent: maybe(str), createdAt: num, expiresAt: num })
const login = object({
  user: object({
    id,
    email: str,
    name: str,
    image: maybe(str),
    emailVerified: bool,
    createdAt: str,
    updatedAt: str,
  }),
})
const credentials = {
  email: str,
  password: { type: 'string', format: 'password', writeOnly: true },
  rememberMe: bool,
}
const messageFields = { id, authorId: id, name: str, content: str, createdAt: str }
const role = { type: 'string', enum: ['owner', 'editor', 'viewer'] }
const count = { type: 'integer', minimum: 0 }
const timestamp = { ...str, format: 'date-time' }
const general = { ...str, const: 'general' }
const channelId = { anyOf: [general, id] }
const projectId = { ...str, pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$' }
const channelFields = {
  name: { ...str, minLength: 1, maxLength: 100, pattern: '^[^\\u0000-\\u001F\\u007F]+$' },
  topic: maybe({ ...str, maxLength: 500, pattern: '^[^\\u0000]*$' }),
}
const channel = object({
  ...channelFields,
  id: channelId,
  position: count,
  isDefault: bool,
  unread: count,
  lastMessageAt: maybe(timestamp),
})
const referenceId = { ...str, pattern: '^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,299}$' }
const reference = object({ pageId: referenceId, nodeId: referenceId }, ['pageId'])
const emoji = { ...str, enum: ['👍', '❤️', '🎉', '👀', '😂', '✅', '🔥', '🙏'] }
const mentionUserIds = { ...array(id), uniqueItems: true, maxItems: 20 }
const revision = { type: 'integer', minimum: 1, maximum: 2147483647 }
const messageContent = { ...str, minLength: 1, maxLength: 8000, pattern: '^[^\\u0000]+$' }
const messageInput = {
  clientId: id,
  content: messageContent,
  replyToId: id,
  mentionUserIds: { ...mentionUserIds, minItems: 1 },
  reference,
}
const attachmentSize = { type: 'integer', minimum: 1, maximum: 16 * 1024 * 1024 }
const attachment = object({
  id,
  filename: {
    ...str,
    minLength: 1,
    maxLength: 255,
    description: 'Filename only. Maximum 255 UTF-8 bytes.',
  },
  contentType: str,
  size: attachmentSize,
})
const attachmentUpload = object({
  file: { ...str, format: 'binary', minLength: 1, maxLength: attachmentSize.maximum },
  message: {
    ...str,
    contentMediaType: 'application/json',
    contentSchema: object(
      {
        ...messageInput,
        content: { ...str, maxLength: 8000, pattern: '^[^\\u0000]*$' },
      },
      ['clientId'],
    ),
    description:
      'JSON text containing a clientId and optional content, replyToId, reference and mentionUserIds.',
  },
})
const channelMessage = object({
  ...messageFields,
  channelId,
  revision,
  editedAt: maybe(timestamp),
  deleted: bool,
  isPinned: bool,
  threadRootId: id,
  replyCount: count,
  attachments: array(attachment),
  replyToId: maybe(id),
  mentionUserIds,
  mentions: { ...array(object({ userId: id, name: str })), maxItems: 20 },
  reference: maybe(reference),
  reactions: array(object({ emoji, count, mine: bool })),
})
const notificationToken = { ...str, minLength: 39, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$' }
const notificationFields = {
  id,
  createdAt: timestamp,
  read: bool,
  actorName: str,
  title: str,
}
const joinRequestTarget = {
  serverId: id,
  requestId: id,
  status: { ...str, enum: ['pending', 'approved', 'rejected'] },
}
const accountEvent = (kinds: string[], type: string, fields: Shape) =>
  object({
    ...notificationFields,
    source: { const: 'account' },
    kind: { ...str, enum: kinds },
    preview: maybe(str),
    target: object({ type: { const: type }, ...fields }),
  })
const notification = {
  oneOf: [
    accountEvent(['dm.message', 'message.mention', 'message.reply'], 'message', {
      channelId: id,
      messageId: id,
      serverId: maybe(id),
      threadId: maybe(id),
    }),
    accountEvent(['friend.requested'], 'friendRequest', { requestId: id }),
    accountEvent(
      ['server.join_requested', 'server.join_approved', 'server.join_rejected'],
      'serverRequest',
      joinRequestTarget,
    ),
    accountEvent(
      ['channel.join_requested', 'channel.join_approved', 'channel.join_rejected'],
      'channelRequest',
      { ...joinRequestTarget, channelId: id },
    ),
    accountEvent(['project.invited', 'project.accepted'], 'projectInvitation', {
      projectId,
      invitationId: id,
    }),
    accountEvent(['order.paid', 'order.shipped'], 'order', { orderId: id }),
    object({
      ...notificationFields,
      source: { const: 'project' },
      kind: { ...str, enum: ['project.mention', 'project.reply'] },
      preview: maybe(str),
      target: object({
        type: { const: 'project' },
        projectId,
        channelId,
        channelName: str,
        messageId: id,
      }),
    }),
    object({
      ...notificationFields,
      source: { const: 'community' },
      kind: { const: 'creator.followed' },
      preview: { type: 'null' },
      target: object({ type: { const: 'creator' }, handle: str }),
    }),
    object({
      ...notificationFields,
      source: { const: 'community' },
      kind: { ...str, enum: ['note.liked', 'note.commented', 'comment.replied', 'note.rated'] },
      preview: { type: 'null' },
      target: object({ type: { const: 'note' }, noteId: str, commentId: str }, ['type', 'noteId']),
    }),
  ],
}
const notificationReceipt = object({ updated: count, unreadCount: count })
const appKind = { ...str, enum: ['app', 'game'] }
const appVisibility = { ...str, enum: ['private', 'community'] }
const viewport = { type: 'integer', minimum: 160, maximum: 4096 }
const appFields = {
  kind: appKind,
  title: { ...str, minLength: 1, maxLength: 100 },
  description: { ...str, maxLength: 500 },
  width: viewport,
  height: viewport,
}
const entry = {
  ...str,
  minLength: 1,
  description: 'Relative HTML entry path inside the selected directory or ZIP.',
}
const appSource = {
  oneOf: [
    object({ type: { const: 'html' }, html: { ...str, minLength: 1 } }),
    object(
      {
        type: { const: 'zip' },
        base64: {
          ...str,
          minLength: 1,
          contentEncoding: 'base64',
          contentMediaType: 'application/zip',
        },
        entry,
      },
      ['type', 'base64'],
    ),
    object(
      {
        type: { const: 'workspace' },
        workspaceId: id,
        revision: count,
        path: {
          ...str,
          minLength: 1,
          description: 'An HTML file or non-root subdirectory inside your workspace.',
        },
        entry,
      },
      ['type', 'workspaceId', 'revision', 'path'],
    ),
  ],
}
const appRelease = object({
  ...appFields,
  id,
  ownerId: id,
  entry: str,
  visibility: appVisibility,
  createdAt: timestamp,
  revokedAt: maybe(timestamp),
  playPath: str,
})
const computer = object({ computerId: maybe(id) })
const grants = object({
  workspaces: bool,
  sandbox: bool,
  code: bool,
  computers: bool,
  launch: bool,
  apps: bool,
  harness: bool,
})
const info = object({
  projectId: str,
  role,
  name: str,
  spaceId: maybe(str),
  unread: num,
  computerId: maybe(id),
  workspaceId: maybe(id),
})
const content = (schema: Shape, mediaType = 'application/json') => ({ [mediaType]: { schema } })
const errorSchemas = {
  AccountBusinessError: {
    ...object(
      {
        code: { ...str, pattern: '^[A-Z][A-Z0-9_]{1,80}$' },
        retryAfter: { type: 'integer', minimum: 1 },
      },
      ['code'],
    ),
    additionalProperties: true,
  },
}
const failureReasons: Record<string, string> = {
  '400': 'Invalid input, duplicate query or out-of-range pagination',
  '401': 'A current account session is required',
  '402': 'Payment required or insufficient funds',
  '403': 'Origin, account or permission denied',
  '404': 'Resource absent or hidden',
  '409': 'State changed or idempotency conflict',
  '413': 'Request payload too large',
  '415': 'Expected application/json',
  '429': 'Request or operation limit exceeded',
  '502': 'Upstream delivery or payment failure',
  '503': 'Service not configured or temporarily unavailable',
  '4XX': 'Other request rejected',
  '5XX': 'Service failure',
}
const errorResponses = Object.fromEntries(
  Object.entries(failureReasons).map(([status, description]) => [
    'AccountBusiness' + status,
    {
      description,
      content: content({ $ref: '#/components/schemas/AccountBusinessError' }),
      ...(['429', '503'].includes(status)
        ? {
            headers: {
              'Retry-After': {
                schema: { type: 'integer', minimum: 1 },
                description: 'Seconds until a retry may be attempted, if provided',
              },
            },
          }
        : {}),
    },
  ]),
)
const failureReferences = (method: string) =>
  Object.fromEntries(
    Object.keys(failureReasons)
      .filter(
        (status) => !['413', '415'].includes(status) || ['post', 'put', 'patch'].includes(method),
      )
      .map((status) => [status, { $ref: '#/components/responses/AccountBusiness' + status }]),
  )
function businessParam(name: string): Shape {
  if (name === 'serverId')
    return {
      ...str,
      description: 'Community UUID or slug',
      minLength: 1,
      maxLength: 100,
      pattern: '^[\\p{L}\\p{N}_-][\\p{L}\\p{N}_.-]{0,99}$',
    }
  if (name === 'emoji')
    return {
      ...str,
      description: 'A non-empty reaction, up to 32 UTF-16 code units',
      minLength: 1,
      maxLength: 32,
      pattern: '^[^\\\\/?#%\\u0000-\\u001f]+$',
    }
  return id
}
export function accountContract(cookieName: string) {
  const paths: Record<string, Record<string, Shape>> = {}
  function add(
    operationId: string,
    method: string,
    path: string,
    response: Shape | null,
    options: {
      body?: Shape
      requestType?: 'multipart/form-data'
      responseType?: 'application/octet-stream' | 'text/html' | 'image/webp'
      status?: 201
      requestHeaders?: Record<string, Shape>
      optionalAccount?: boolean
      responseHeaders?: Shape
      public?: boolean
      query?: string | Record<string, Shape>
      requiredQuery?: string[]
      params?: Record<string, Shape>
      description?: string
      redirect?: boolean
    } = {},
  ) {
    const parameters: Shape[] = (path.match(/\{\w+\}/g) ?? [])
      .map((segment) => segment.slice(1, -1))
      .map((name) => ({
        in: 'path',
        name,
        required: true,
        schema: options.params?.[name] ?? (name === 'projectId' ? projectId : str),
      }))
    if (operationId === 'accountAuthorize')
      for (const name of ['code', 'error']) parameters.push({ in: 'query', name, schema: str })
    for (const [name, schema] of Object.entries(options.requestHeaders ?? {}))
      parameters.push({ in: 'header', name, required: true, schema })
    if (typeof options.query === 'string')
      parameters.push({ in: 'query', name: options.query, schema: str })
    else
      for (const [name, schema] of Object.entries(options.query ?? {}))
        parameters.push({
          in: 'query',
          name,
          schema,
          ...(options.requiredQuery?.includes(name) ? { required: true } : {}),
        })
    if (method !== 'get')
      parameters.push({
        in: 'header',
        name: 'Origin',
        required: true,
        schema: str,
        description: 'Exact first-party origin',
      })
    const entry = paths[path] ?? (paths[path] = {})
    entry[method] = {
      operationId,
      ...(options.description && { description: options.description }),
      tags: ['Account and project services'],
      parameters,
      security: options.public
        ? []
        : options.optionalAccount
          ? [{ accountCookie: [] }, {}]
          : [{ accountCookie: [] }],
      ...(options.body
        ? { requestBody: { required: true, content: content(options.body, options.requestType) } }
        : {}),
      responses: {
        ...(options.redirect
          ? {
              303: {
                description: 'Continue in the system browser',
                headers: { Location: { schema: str } },
              },
            }
          : response
            ? {
                [options.status ?? 200]: {
                  description: 'Success',
                  content: content(response, options.responseType),
                  ...(options.responseHeaders && { headers: options.responseHeaders }),
                },
              }
            : { 204: { description: 'Revoked' } }),
        ...(path.startsWith(business.base + '/')
          ? failureReferences(method)
          : { default: { description: 'Request rejected or service unavailable' } }),
      },
    }
  }
  const session = '/api/v1/session',
    me = '/api/v1/me',
    projects = '/api/v1/project-services',
    project = projects + '/{projectId}'
  add('accountSignUp', 'post', '/api/auth/sign-up/email', login, {
    public: true,
    body: object(
      {
        ...credentials,
        name: str,
        username: str,
        inviteCode: str,
        password: { ...credentials.password, minLength: 12, maxLength: 72 },
      },
      ['name', 'email', 'password'],
    ),
  })
  add('accountSignIn', 'post', '/api/auth/sign-in/email', login, {
    public: true,
    body: object(credentials, ['email', 'password']),
  })
  add(
    'accountPasswordResetStart',
    'post',
    '/api/auth/password-reset/start',
    object({ ok: bool, expiresIn: num }),
    {
      public: true,
      body: object({ email: str, locale: str }, ['email']),
    },
  )
  add(
    'accountPasswordResetComplete',
    'post',
    '/api/auth/password-reset/complete',
    object({ ok: bool }),
    {
      public: true,
      body: object({ token: str, newPassword: str, confirmPassword: str }),
    },
  )
  const provider = { type: 'string', enum: ['google', 'github'] }
  add(
    'accountMethods',
    'get',
    '/api/auth/methods',
    object({ issuer: str, providers: array(provider), linked: array(provider) }),
    { public: true },
  )
  add('accountBeginSignIn', 'post', '/api/auth/federation/start', object({ url: str }), {
    public: true,
    body: object({ provider, link: bool, desktop: bool, returnTo: str }, ['provider']),
  })
  add('accountLaunchSignIn', 'get', '/api/auth/federation/launch/{id}', null, {
    public: true,
    redirect: true,
  })
  add('accountAuthorize', 'get', '/api/auth/callback/{provider}', null, {
    public: true,
    redirect: true,
    query: 'state',
  })
  add(
    'accountFinishSignIn',
    'post',
    '/api/auth/federation/finish',
    object({ linked: bool, returnTo: str }),
    { public: true, body: object({ proof: str }) },
  )
  add('accountDeviceCode', 'get', '/api/auth/federation/device', object({ code: str }), {
    public: true,
  })
  add(
    'accountRelay',
    'post',
    '/api/auth/relay',
    { oneOf: [object({ code: maybe(str) }), object({ ok: bool })] },
    { public: true, body: object({ code: str }, []) },
  )
  add('accountSignOut', 'post', '/api/auth/sign-out', object({ success: bool }))
  add(
    'identitySession',
    'get',
    session,
    maybe(object({ user: creator, expiresAt: num, emailVerified: bool })),
    { public: true },
  )
  add('identityMe', 'get', me, creator)
  add(
    'identityPermissions',
    'get',
    me + '/permissions',
    object({ role: { enum: ['member', 'curator', 'admin'] }, grants, computerWorkerOnline: bool }),
  )
  add('identityUpdateProfile', 'patch', me, creator, {
    body: { ...object(profile, []), minProperties: 1 },
  })
  add('identityCreator', 'get', '/api/v1/creators/by-handle/{handle}', creator, { public: true })
  add('identityCreatorById', 'get', '/api/v1/creators/{id}', creator, { public: true })
  add('identitySessions', 'get', session + 's', object({ items: array(device) }))
  add('identityRevokeSession', 'delete', session + 's/{id}', null)
  add(
    'projectServices',
    'get',
    projects,
    object({ items: array(info), nextCursor: maybe(str), selected: maybe(info) }, [
      'items',
      'nextCursor',
    ]),
    {
      query: {
        after: str,
        q: { ...str, maxLength: 128 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 100 },
        selected: str,
      },
    },
  )
  add('projectComputer', 'put', project + '/computer', computer, { body: computer })
  const channels = project + '/channels',
    room = channels + '/{channelId}',
    messages = room + '/messages',
    item = messages + '/{messageId}',
    reaction = item + '/reactions/{emoji}'
  const roomParams = { channelId }
  const messageParams = { ...roomParams, messageId: id }
  const reactionParams = { ...messageParams, emoji }
  const agentState = object({ status: str, reply: str, activity: str })
  add(
    'projectTranscript',
    'post',
    item + '/attachments/{attachmentId}/transcript',
    object({ text: str }),
    { params: { ...messageParams, attachmentId: id } },
  )
  add('projectInteraction', 'get', item + '/interactive-state', object({ action: maybe(num) }), {
    params: messageParams,
  })
  add(
    'submitProjectInteraction',
    'post',
    item + '/interactive-state',
    object({ action: maybe(num) }),
    { params: messageParams, body: object({ action: num, revision: num }) },
  )
  add('projectAgentState', 'get', item + '/agent', agentState, { params: messageParams })
  add('startProjectAgent', 'post', item + '/agent', agentState, { params: messageParams })

  const caps = object({
    polls: bool,
    preferences: bool,
    typing: bool,
    voice: bool,
    manage: bool,
    bot: bool,
    transcription: bool,
  })
  const enabled = object({ enabled: bool })
  const prefs = object({
    muted: array(str),
    bookmarks: array(
      object({
        id,
        projectId: str,
        channelId,
        channelName: str,
        authorId: id,
        authorName: str,
        content: str,
        createdAt: str,
        savedAt: str,
      }),
    ),
  })
  const poll = object({
    id,
    multiple: bool,
    closed: bool,
    options: array(object({ answer: num, text: str, count: num, mine: bool })),
  })
  add('projectCapabilities', 'get', project + '/capabilities', caps, {})
  add('projectPreferences', 'get', project + '/preferences', prefs, {})
  add('readAllProjectChannels', 'put', channels + '/read-all', object({ changed: count }), {})
  add('muteProjectChannel', 'put', room + '/mute', enabled, { params: roomParams, body: enabled })
  add('bookmarkProjectMessage', 'put', item + '/bookmark', enabled, {
    params: messageParams,
    body: enabled,
  })
  add(
    'projectReactors',
    'get',
    reaction,
    object({ items: array(object({ userId: id, name: str })) }),
    { params: reactionParams },
  )
  add('createProjectPoll', 'post', room + '/polls', channelMessage, {
    params: roomParams,
    body: object(
      {
        clientId: id,
        question: { ...str, maxLength: 300 },
        answers: { ...array({ ...str, maxLength: 55 }), minItems: 2, maxItems: 10 },
        multiple: bool,
        replyToId: id,
      },
      ['clientId', 'question', 'answers', 'multiple'],
    ),
  })
  add('projectPoll', 'get', item + '/poll', poll, { params: messageParams })
  add('updateProjectPoll', 'put', item + '/poll', poll, {
    params: messageParams,
    body: { oneOf: [object({ choices: array(num) }), object({ close: { const: true } })] },
  })
  add(
    'projectVoice',
    'post',
    room + '/voice',
    object({
      appId: str,
      channel: str,
      uid: num,
      screenUid: num,
      token: str,
      screenToken: str,
      expires: num,
      members: array(object({ id, name: str, uid: num, screenUid: num })),
    }),
    { params: roomParams },
  )

  add(
    'projectMembers',
    'get',
    project + '/members',
    page(
      object({
        userId: id,
        name: str,
        role,
        avatarUrl: maybe(str),
      }),
    ),
    {
      query: { after: id, limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 } },
    },
  )
  add(
    'projectChannels',
    'get',
    channels,
    object({
      items: { ...array(channel), maxItems: 100 },
      defaultChannelId: general,
      canManage: bool,
    }),
  )
  add('createProjectChannel', 'post', channels, channel, {
    body: object(channelFields, ['name']),
  })
  add('updateProjectChannel', 'patch', room, channel, {
    params: { channelId: id },
    body: { ...object(channelFields, []), minProperties: 1 },
  })
  add('archiveProjectChannel', 'delete', room, object({ archived: { const: true } }), {
    params: { channelId: id },
  })
  add(
    'projectChannelMessages',
    'get',
    messages,
    object({
      items: { ...array(channelMessage), maxItems: 50 },
      nextCursor: maybe(id),
      nextAfter: maybe(id),
    }),
    {
      params: roomParams,
      query: {
        before: id,
        after: id,
        around: id,
        q: { ...str, minLength: 1, maxLength: 128 },
        pinned: { ...bool, const: true },
        thread: id,
      },
      description:
        'Choose at most one cursor (before, after, around) and one filter (q, pinned, thread). Use around only without a filter. Search matches literal text in content and filenames. Thread accepts any message in the chain. Items are ordered oldest first.',
    },
  )
  add('postProjectChannelMessage', 'post', messages, channelMessage, {
    params: roomParams,
    body: object(messageInput, ['clientId', 'content']),
  })
  add('postProjectChannelAttachment', 'post', messages + '/attachments', channelMessage, {
    params: roomParams,
    requestType: 'multipart/form-data',
    body: attachmentUpload,
    description: 'Send one nonempty file of up to 16 MiB and a JSON message field.',
  })
  add(
    'downloadProjectChannelAttachment',
    'get',
    item + '/attachments/{attachmentId}',
    { ...str, format: 'binary' },
    {
      params: { ...messageParams, attachmentId: id },
      responseType: 'application/octet-stream',
      responseHeaders: {
        'Content-Length': { schema: attachmentSize },
        'Content-Disposition': {
          schema: str,
          description: 'Attachment with a UTF-8 encoded filename.',
        },
        'Cache-Control': { schema: { ...str, const: 'private, no-store' } },
      },
    },
  )
  add('pinProjectChannelMessage', 'put', item + '/pin', channelMessage, { params: messageParams })
  add('unpinProjectChannelMessage', 'delete', item + '/pin', channelMessage, {
    params: messageParams,
  })
  add('editProjectChannelMessage', 'patch', item, channelMessage, {
    params: messageParams,
    body: object({ content: messageContent, revision }),
  })
  add('deleteProjectChannelMessage', 'delete', item, channelMessage, { params: messageParams })
  add('addProjectChannelReaction', 'put', reaction, channelMessage, { params: reactionParams })
  add('removeProjectChannelReaction', 'delete', reaction, channelMessage, {
    params: reactionParams,
  })
  add('readProjectChannelMessages', 'put', room + '/read', object({ changed: count }), {
    params: roomParams,
    body: object({ through: id }),
  })
  const center = '/api/v1/notification-center'
  add(
    'notificationCenter',
    'get',
    center,
    object({
      items: { ...array(notification), maxItems: 50 },
      nextCursor: maybe(notificationToken),
      unreadCount: count,
      watermark: maybe(notificationToken),
    }),
    {
      description:
        'Use limit=0 without a cursor to fetch only the unread count. A watermark is available only on the first page with limit > 0 and unread items. Keep the session and unreadOnly filter unchanged while paging.',
      query: {
        cursor: notificationToken,
        limit: { type: 'integer', minimum: 0, maximum: 50, default: 20 },
        unreadOnly: { ...bool, default: false },
      },
    },
  )
  add('readPlatformNotification', 'put', center + '/{id}/read', notificationReceipt, {
    params: { id },
    body: object({}),
  })
  add('readPlatformNotifications', 'put', center + '/read-all', notificationReceipt, {
    body: object({ through: notificationToken }),
    description: 'Use the server-issued watermark, never a message ID or a local timestamp.',
  })
  const apps = '/api/v1/hosted-apps'
  const app = apps + '/{id}'
  const appParams = { id }
  add(
    'listHostedApps',
    'get',
    apps,
    object({ items: { ...array(appRelease), maxItems: 100 }, nextCursor: maybe(id) }),
    {
      query: {
        after: id,
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 30 },
        kind: appKind,
        visibility: appVisibility,
      },
      description: 'List active releases owned by this account in ascending ID order.',
    },
  )
  add('createHostedApp', 'post', apps, appRelease, {
    status: 201,
    body: object(
      {
        ...appFields,
        width: { ...viewport, default: 960 },
        height: { ...viewport, default: 540 },
        source: appSource,
      },
      ['kind', 'title', 'source'],
    ),
    description:
      'Create a private, immutable release. Maximum 12 MiB JSON, 8 MiB archive or individual file, 16 MiB unpacked and 128 files.',
  })
  add('getHostedApp', 'get', app, appRelease, {
    params: appParams,
    optionalAccount: true,
    description:
      'The owner can read private releases. Visitors can access games linked from a currently public community note.',
  })
  add('publishHostedApp', 'post', app + '/publish', appRelease, {
    params: appParams,
    description:
      'Allow this game to be linked from community notes. The note must be published separately.',
  })
  add('deleteHostedApp', 'delete', app, null, {
    params: appParams,
    description: 'Permanently revoke this release and release its storage references.',
  })
  add('playHostedApp', 'get', app + '/play', str, {
    params: appParams,
    optionalAccount: true,
    responseType: 'text/html',
    requestHeaders: {
      'Sec-Fetch-Dest': { ...str, const: 'iframe' },
      'Sec-Fetch-Site': { ...str, const: 'same-origin' },
    },
    description:
      'Embed playPath in a same-origin iframe sandboxed with allow-scripts only. Every request checks visibility.',
  })
  const definitions: Record<string, Record<string, string>> = business.schemas
  const fields = (name: string, request: boolean) =>
    Object.fromEntries(
      Object.entries(definitions[name]!).map(([key, value]) => [key, shape(value, request)]),
    )
  function required(name: string) {
    return Object.entries(definitions[name]!)
      .filter(([, type]) => !type.endsWith('?'))
      .map(([key]) => key)
  }
  function shape(type: string, request: boolean): Shape {
    if (type.endsWith('?'))
      return request ? shape(type.slice(0, -1), true) : maybe(shape(type.slice(0, -1), false))
    if (type.endsWith('[]')) return array(shape(type.slice(0, -2), request))
    if (type === 'id') return id
    if (type === 'key') return { ...str, minLength: 8, maxLength: 200 }
    if (type === 'binary') return { type: 'string', format: 'binary' }
    if (type === 'unknown') return {}
    if (!Object.hasOwn(definitions, type)) return { type }
    return object(fields(type, request), required(type))
  }
  function businessQuery(name: string) {
    const query = fields(name, true)
    if (query.limit) query.limit = { ...query.limit, minimum: 1, maximum: 100 }
    if (query.offset) query.offset = { ...query.offset, minimum: 0, maximum: 99999999 }
    return query
  }
  for (const op of business.operations) {
    const path = business.base + op.path.replace(/:(\w+)/g, '{$1}')
    add(
      'business' + op.name.charAt(0).toUpperCase() + op.name.slice(1),
      op.method.toLowerCase(),
      path,
      shape(op.response, false),
      {
        ...(op.response === 'binary'
          ? { responseType: op.name === 'shopImage' ? 'image/webp' : 'application/octet-stream' }
          : {}),
        ...(op.status === 201 ? { status: 201 } : {}),
        ...(op.body
          ? op.multipart
            ? {
                requestType: 'multipart/form-data',
                body: object({
                  file: {
                    ...str,
                    format: 'binary',
                    minLength: 1,
                    maxLength: op.maxFileBytes ?? attachmentSize.maximum,
                  },
                  message: {
                    ...str,
                    contentMediaType: 'application/json',
                    contentSchema: shape(op.body, true),
                  },
                }),
              }
            : { body: shape(op.body, true) }
          : op.method === 'POST'
            ? { body: object({}) }
            : {}),
        ...(op.query ? { query: businessQuery(op.query), requiredQuery: required(op.query) } : {}),
        params: Object.fromEntries(
          [...op.path.matchAll(/:(\w+)/g)].map((m) => [m[1], businessParam(m[1]!)]),
        ),
      },
    )
  }
  return {
    openapi: '3.1.0',
    info: { title: 'Ninoid account and project services', version: '1' },
    paths,
    components: {
      schemas: errorSchemas,
      responses: errorResponses,
      securitySchemes: { accountCookie: { type: 'apiKey', in: 'cookie', name: cookieName } },
    },
  }
}
