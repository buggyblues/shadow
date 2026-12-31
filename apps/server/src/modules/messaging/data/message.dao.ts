import { inSpace } from '../channel-visibility'
import { readableConversationIds } from './conversation-visibility'
import { changeAsAuthor, submitForAccount, type MessageSubmission } from './message-submissions'
import { and, asc, desc, eq, exists, inArray, isNull, lt, ne, sql } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../../../db'
import {
  attachments,
  channelMembers,
  channels,
  messageInteractiveSubmissions,
  messages,
  reactions,
  threads,
  users,
} from '../../../db/schema'

// Keep PostgreSQL microseconds: converting this boundary to a JS Date can
// silently omit messages, including simultaneous writes from a single transaction.
const clock = sql<string>`to_char(${messages.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
const position = sql`(${messages.createdAt}, ${messages.id})`
function boundary(row: { clock: string; message: { id: string } }) {
  return sql`(${row.clock}::timestamptz,${row.message.id}::uuid)`
}
function before(cursor: string) {
  const match =
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)~([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/.exec(
      cursor,
    )
  if (match && match[1] && match[2] && Number.isFinite(Date.parse(match[1]))) {
    return sql`${position} < ${boundary({ clock: match[1], message: { id: match[2] } })}`
  }
  const time = new Date(cursor)
  if (!Number.isFinite(time.getTime()))
    throw Object.assign(new Error('Invalid message cursor'), {
      status: 400,
      code: 'INVALID_CURSOR',
    })
  return lt(messages.createdAt, time)
}
function pageSize(limit: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200)
    throw Object.assign(new Error('Invalid page size'), { status: 400, code: 'INVALID_PAGINATION' })
  return limit
}

export interface ChannelListMemberPreview {
  id: string
  username: string
  displayName: string | null
  avatarUrl: string | null
  status: 'online' | 'idle' | 'dnd' | 'offline' | null
  lastSpokeAt: Date | null
}

export interface ChannelListMessagePreview {
  id: string
  content: string
  createdAt: Date
  attachmentCount: number
  attachmentPreviews: ChannelListAttachmentPreview[]
  author: {
    id: string
    username: string
    displayName: string | null
  } | null
}

export interface ChannelListAttachmentPreview {
  id: string
  filename: string
  contentType: string
  kind: 'file' | 'image' | 'voice'
}

export interface ChannelListPreview {
  lastMessagePreview: ChannelListMessagePreview | null
  memberPreviews: ChannelListMemberPreview[]
}

export class MessageDao {
  constructor(private deps: { db: Database }) {}

  private get db() {
    return this.deps.db
  }

  private authorColumns = {
    id: users.id,
    username: users.username,
    displayName: users.displayName,
    avatarUrl: users.avatarUrl,
    status: users.status,
    isBot: users.isBot,
  }

  private threadColumns = {
    id: threads.id,
    name: threads.name,
    channelId: threads.channelId,
    parentMessageId: threads.parentMessageId,
    creatorId: threads.creatorId,
    isArchived: threads.isArchived,
    createdAt: threads.createdAt,
    updatedAt: threads.updatedAt,
    messageCount: sql<number>`(
      CASE WHEN EXISTS (
        SELECT 1
        FROM ${messages} source_message
        WHERE source_message.id = ${sql.raw('"threads"."parent_message_id"')}
      ) THEN 1 ELSE 0 END
    ) + COALESCE((
      SELECT COUNT(*)::int
      FROM ${messages} thread_messages
      WHERE thread_messages.thread_id = ${sql.raw('"threads"."id"')}
    ), 0)`,
  }

  async findById(id: string) {
    const result = await this.db.select().from(messages).where(eq(messages.id, id)).limit(1)
    return result[0] ?? null
  }

  async findInteractiveSubmission(sourceMessageId: string, blockId: string, userId: string) {
    const result = await this.db
      .select()
      .from(messageInteractiveSubmissions)
      .where(
        and(
          eq(messageInteractiveSubmissions.sourceMessageId, sourceMessageId),
          eq(messageInteractiveSubmissions.blockId, blockId),
          eq(messageInteractiveSubmissions.userId, userId),
        ),
      )
      .limit(1)
    return result[0] ?? null
  }

  async findInteractiveSubmissionsForSources(sourceMessageIds: string[], userId: string) {
    if (sourceMessageIds.length === 0) return []
    return this.db
      .select()
      .from(messageInteractiveSubmissions)
      .where(
        and(
          inArray(messageInteractiveSubmissions.sourceMessageId, sourceMessageIds),
          eq(messageInteractiveSubmissions.userId, userId),
        ),
      )
      .orderBy(asc(messageInteractiveSubmissions.createdAt))
  }

  async createInteractiveSubmission(data: {
    sourceMessageId: string
    blockId: string
    userId: string
    actionId: string
    value: string
    values?: Record<string, string>
  }) {
    const result = await this.db
      .insert(messageInteractiveSubmissions)
      .values(data)
      .onConflictDoNothing()
      .returning()
    return result[0] ?? null
  }

  async updateInteractiveSubmissionResponse(id: string, responseMessageId: string) {
    const result = await this.db
      .update(messageInteractiveSubmissions)
      .set({ responseMessageId, updatedAt: new Date() })
      .where(eq(messageInteractiveSubmissions.id, id))
      .returning()
    return result[0] ?? null
  }

  async findByChannelId(
    channelId: string,
    limit = 50,
    cursor?: string,
    scope?: { serverId: string },
  ) {
    const conditions = [eq(messages.channelId, channelId), isNull(messages.threadId)]
    if (scope) {
      conditions.push(
        exists(
          this.db
            .select({ id: channels.id })
            .from(channels)
            .where(and(eq(channels.id, channelId), inSpace(scope.serverId))),
        ),
      )
    }
    if (cursor) {
      conditions.push(before(cursor))
    }

    // Fetch one extra record to determine if there are more older messages
    const fetchLimit = pageSize(limit) + 1
    const rows = await this.db
      .select({
        clock,
        message: messages,
        author: this.authorColumns,
      })
      .from(messages)
      .leftJoin(users, eq(messages.authorId, users.id))
      .where(and(...conditions))
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(fetchLimit)

    const hasMore = rows.length > limit
    const trimmed = rows.slice(0, limit).reverse() // oldest-to-newest for display
    const first = trimmed[0]
    const nextCursor = hasMore && first ? first.clock + '~' + first.message.id : null
    const msgList = trimmed.map((r) => ({ ...r.message, author: r.author }))

    // Batch-fetch attachments and reactions for all messages
    if (msgList.length > 0) {
      const msgIds = msgList.map((m) => m.id)
      const [atts, reacts] = await Promise.all([
        this.db.select().from(attachments).where(inArray(attachments.messageId, msgIds)),
        this.db.select().from(reactions).where(inArray(reactions.messageId, msgIds)),
      ])
      const attMap = new Map<string, typeof atts>()
      for (const att of atts) {
        const list = attMap.get(att.messageId) ?? []
        list.push(att)
        attMap.set(att.messageId, list)
      }
      const reactionMap = this.groupReactionsByMessage(reacts)
      return {
        messages: msgList.map((m) => ({
          ...m,
          attachments: attMap.get(m.id) ?? [],
          reactions: reactionMap.get(m.id) ?? [],
        })),
        nextCursor,
        hasMore,
      }
    }

    return {
      messages: msgList.map((m) => ({
        ...m,
        attachments: [] as (typeof attachments.$inferSelect)[],
        reactions: [] as Array<{ emoji: string; count: number; userIds: string[] }>,
      })),
      nextCursor,
      hasMore,
    }
  }

  async findChannelListPreviews(channelIds: string[], memberLimit = 6) {
    if (channelIds.length === 0) return new Map<string, ChannelListPreview>()

    const previewByChannel = new Map<string, ChannelListPreview>(
      channelIds.map((channelId) => [channelId, { lastMessagePreview: null, memberPreviews: [] }]),
    )

    const latestMessages = await this.db
      .selectDistinctOn([messages.channelId], {
        id: messages.id,
        channelId: messages.channelId,
        content: messages.content,
        createdAt: messages.createdAt,
        authorId: messages.authorId,
        authorUsername: users.username,
        authorDisplayName: users.displayName,
      })
      .from(messages)
      .leftJoin(users, eq(messages.authorId, users.id))
      .where(and(inArray(messages.channelId, channelIds), isNull(messages.threadId)))
      .orderBy(messages.channelId, desc(messages.createdAt), desc(messages.id))

    const latestMessageIds = latestMessages.map((message) => message.id)
    const attachmentCountByMessage = new Map<string, number>()
    const attachmentPreviewByMessage = new Map<string, ChannelListAttachmentPreview[]>()
    if (latestMessageIds.length > 0) {
      const attachmentCounts = await this.db
        .select({
          messageId: attachments.messageId,
          count: sql<number>`COUNT(*)::int`,
        })
        .from(attachments)
        .where(inArray(attachments.messageId, latestMessageIds))
        .groupBy(attachments.messageId)

      for (const row of attachmentCounts) {
        attachmentCountByMessage.set(row.messageId, row.count)
      }

      const attachmentPreviewRows = await this.db
        .select({
          id: attachments.id,
          messageId: attachments.messageId,
          filename: attachments.filename,
          contentType: attachments.contentType,
          kind: attachments.kind,
        })
        .from(attachments)
        .where(inArray(attachments.messageId, latestMessageIds))
        .orderBy(attachments.messageId, asc(attachments.createdAt), asc(attachments.id))

      for (const row of attachmentPreviewRows) {
        const previews = attachmentPreviewByMessage.get(row.messageId) ?? []
        if (previews.length >= 3) continue
        previews.push({
          id: row.id,
          filename: row.filename,
          contentType: row.contentType,
          kind: row.kind,
        })
        attachmentPreviewByMessage.set(row.messageId, previews)
      }
    }

    for (const message of latestMessages) {
      const preview = previewByChannel.get(message.channelId)
      if (!preview) continue
      preview.lastMessagePreview = {
        id: message.id,
        content: message.content,
        createdAt: message.createdAt,
        attachmentCount: attachmentCountByMessage.get(message.id) ?? 0,
        attachmentPreviews: attachmentPreviewByMessage.get(message.id) ?? [],
        author:
          message.authorId && message.authorUsername
            ? {
                id: message.authorId,
                username: message.authorUsername,
                displayName: message.authorDisplayName,
              }
            : null,
      }
    }

    try {
      const safeMemberLimit = Math.max(1, Math.min(memberLimit, 6))
      const channelIdList = sql.join(
        channelIds.map((channelId) => sql`${channelId}`),
        sql`, `,
      )
      const memberRows = await this.db.execute<{
        channelId: string
        id: string
        username: string
        displayName: string | null
        avatarUrl: string | null
        status: 'online' | 'idle' | 'dnd' | 'offline' | null
        lastSpokeAt: Date | null
      }>(sql`
        WITH latest_member_speech AS (
          SELECT
            ${messages.channelId} AS "channelId",
            ${messages.authorId} AS "userId",
            MAX(${messages.createdAt}) AS "lastSpokeAt"
          FROM ${messages}
          WHERE ${messages.channelId} IN (${channelIdList})
            AND ${messages.threadId} IS NULL
          GROUP BY ${messages.channelId}, ${messages.authorId}
        ),
        ranked_members AS (
          SELECT
            ${channelMembers.channelId} AS "channelId",
            ${users.id} AS "id",
            ${users.username} AS "username",
            ${users.displayName} AS "displayName",
            ${users.avatarUrl} AS "avatarUrl",
            ${users.status} AS "status",
            latest_member_speech."lastSpokeAt" AS "lastSpokeAt",
            ROW_NUMBER() OVER (
              PARTITION BY ${channelMembers.channelId}
              ORDER BY
                CASE WHEN latest_member_speech."lastSpokeAt" IS NULL THEN 1 ELSE 0 END ASC,
                latest_member_speech."lastSpokeAt" DESC NULLS LAST,
                ${channelMembers.joinedAt} ASC,
                ${users.id} ASC
            ) AS "previewRank"
          FROM ${channelMembers}
          INNER JOIN ${users} ON ${users.id} = ${channelMembers.userId}
          LEFT JOIN latest_member_speech
            ON latest_member_speech."channelId" = ${channelMembers.channelId}
            AND latest_member_speech."userId" = ${channelMembers.userId}
          WHERE ${channelMembers.channelId} IN (${channelIdList})
        )
        SELECT
          "channelId",
          "id",
          "username",
          "displayName",
          "avatarUrl",
          "status",
          "lastSpokeAt"
        FROM ranked_members
        WHERE "previewRank" <= ${safeMemberLimit}
        ORDER BY "channelId", "previewRank"
      `)

      for (const row of memberRows) {
        const preview = previewByChannel.get(row.channelId)
        if (!preview) continue
        preview.memberPreviews.push({
          id: row.id,
          username: row.username,
          displayName: row.displayName,
          avatarUrl: row.avatarUrl,
          status: row.status,
          lastSpokeAt: row.lastSpokeAt,
        })
      }
    } catch {
      // Older installs may not have channel_members yet; message previews remain useful.
    }

    return previewByChannel
  }

  async findWindowAroundMessage(channelId: string, messageId: string, limit = 50) {
    const targetRows = await this.db
      .select({
        clock,
        message: messages,
        author: this.authorColumns,
      })
      .from(messages)
      .leftJoin(users, eq(messages.authorId, users.id))
      .where(
        and(
          eq(messages.channelId, channelId),
          eq(messages.id, messageId),
          isNull(messages.threadId),
        ),
      )
      .limit(1)

    const target = targetRows[0]
    if (!target) return null

    const safeLimit = Math.max(1, Math.min(limit, 100))
    const beforeLimit = Math.floor((safeLimit - 1) / 2)
    const afterLimit = safeLimit - beforeLimit - 1
    const beforeFetchLimit = beforeLimit + 1

    const [olderRows, newerRows] = await Promise.all([
      this.db
        .select({
          clock,
          message: messages,
          author: this.authorColumns,
        })
        .from(messages)
        .leftJoin(users, eq(messages.authorId, users.id))
        .where(
          and(
            eq(messages.channelId, channelId),
            isNull(messages.threadId),
            sql`${position} < ${boundary(target)}`,
          ),
        )
        .orderBy(desc(messages.createdAt), desc(messages.id))
        .limit(beforeFetchLimit),
      this.db
        .select({
          clock,
          message: messages,
          author: this.authorColumns,
        })
        .from(messages)
        .leftJoin(users, eq(messages.authorId, users.id))
        .where(
          and(
            eq(messages.channelId, channelId),
            isNull(messages.threadId),
            sql`${position} > ${boundary(target)}`,
          ),
        )
        .orderBy(asc(messages.createdAt), asc(messages.id))
        .limit(afterLimit),
    ])

    const hasMore = olderRows.length > beforeLimit
    const rows = [...olderRows.slice(0, beforeLimit).reverse(), target, ...newerRows]
    const first = rows[0]
    const nextCursor = hasMore && first ? first.clock + '~' + first.message.id : null
    const msgList = rows.map((r) => ({ ...r.message, author: r.author }))

    if (msgList.length === 0) return { messages: [], hasMore }

    const msgIds = msgList.map((m) => m.id)
    const [atts, reacts] = await Promise.all([
      this.db.select().from(attachments).where(inArray(attachments.messageId, msgIds)),
      this.db.select().from(reactions).where(inArray(reactions.messageId, msgIds)),
    ])
    const attMap = new Map<string, typeof atts>()
    for (const att of atts) {
      const list = attMap.get(att.messageId) ?? []
      list.push(att)
      attMap.set(att.messageId, list)
    }
    const reactionMap = this.groupReactionsByMessage(reacts)

    return {
      messages: msgList.map((m) => ({
        ...m,
        attachments: attMap.get(m.id) ?? [],
        reactions: reactionMap.get(m.id) ?? [],
      })),
      nextCursor,
      hasMore,
    }
  }

  private groupReactionsByMessage(rows: (typeof reactions.$inferSelect)[]) {
    const byMessage = new Map<
      string,
      Map<string, { emoji: string; count: number; userIds: string[] }>
    >()
    for (const row of rows) {
      let grouped = byMessage.get(row.messageId)
      if (!grouped) {
        grouped = new Map()
        byMessage.set(row.messageId, grouped)
      }
      const current = grouped.get(row.emoji)
      if (current) {
        current.count += 1
        current.userIds.push(row.userId)
      } else {
        grouped.set(row.emoji, { emoji: row.emoji, count: 1, userIds: [row.userId] })
      }
    }
    return new Map(
      [...byMessage.entries()].map(([messageId, grouped]) => [messageId, [...grouped.values()]]),
    )
  }

  async findByThreadId(threadId: string, limit = 50, cursor?: string) {
    const conditions = [eq(messages.threadId, threadId)]
    if (cursor) {
      conditions.push(before(cursor))
    }

    const rows = await this.db
      .select({
        clock,
        message: messages,
        author: this.authorColumns,
      })
      .from(messages)
      .leftJoin(users, eq(messages.authorId, users.id))
      .where(and(...conditions))
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(pageSize(limit))

    const msgList = rows
      .reverse()
      .map((r) => ({ ...r.message, author: r.author, cursor: r.clock + '~' + r.message.id }))

    // Batch-fetch attachments
    if (msgList.length > 0) {
      const msgIds = msgList.map((m) => m.id)
      const atts = await this.db
        .select()
        .from(attachments)
        .where(inArray(attachments.messageId, msgIds))
      const attMap = new Map<string, typeof atts>()
      for (const att of atts) {
        const list = attMap.get(att.messageId) ?? []
        list.push(att)
        attMap.set(att.messageId, list)
      }
      return msgList.map((m) => ({ ...m, attachments: attMap.get(m.id) ?? [] }))
    }

    return msgList.map((m) => ({ ...m, attachments: [] as (typeof attachments.$inferSelect)[] }))
  }

  async create(
    data: {
      content: string
      channelId: string
      authorId: string
      threadId?: string
      replyToId?: string
      metadata?: Record<string, unknown>
      authorizeWrite?: (tx: DatabaseTransaction) => Promise<void>
    },
    db: Database | DatabaseTransaction = this.db,
  ) {
    const { authorizeWrite, ...values } = data
    const insert = async (target: Database | DatabaseTransaction) => {
      const [result] = await target.insert(messages).values(values).returning()
      return result
    }
    if (!authorizeWrite && !data.threadId && !data.replyToId) return insert(db)
    return db.transaction(async (tx) => {
      // Validate references in the same transaction as the write. A channel
      // reply must never import content from a different channel or thread.
      // Lock messages before threads, as in createThread and updateThread.
      const [target] = data.replyToId
        ? await tx
            .select({ id: messages.id, threadId: messages.threadId })
            .from(messages)
            .where(and(eq(messages.id, data.replyToId), eq(messages.channelId, data.channelId)))
            .for('share')
        : []
      const [thread] = data.threadId
        ? await tx
            .select({ parent: threads.parentMessageId, archived: threads.isArchived })
            .from(threads)
            .where(and(eq(threads.id, data.threadId), eq(threads.channelId, data.channelId)))
            .for('share')
        : []
      if (data.threadId && !thread)
        throw Object.assign(new Error('Thread not found'), { status: 404 })
      if (thread?.archived) throw Object.assign(new Error('Thread is archived'), { status: 400 })
      if (data.replyToId) {
        if (
          !target ||
          ((target.threadId ?? null) !== (data.threadId ?? null) && target.id !== thread?.parent)
        )
          throw Object.assign(new Error('Reply target not found'), {
            status: 404,
            code: 'REPLY_TARGET_NOT_FOUND',
          })
      }
      await authorizeWrite?.(tx)
      return insert(tx)
    })
  }

  submit(data: Parameters<MessageDao['create']>[0], request: MessageSubmission) {
    return submitForAccount(this.db, data.channelId, data.authorId, request, (tx) =>
      this.create(data, tx),
    )
  }

  /** Scoped update by message id only if the user is the sender */
  async updateById(id: string, sender: string, content: string, sessionId?: string) {
    return changeAsAuthor(this.db, id, sender, sessionId, async (tx) => {
      const [updated] = await tx
        .update(messages)
        .set({ content, isEdited: true, updatedAt: sql`clock_timestamp()` })
        .where(and(eq(messages.id, id), eq(messages.authorId, sender)))
        .returning()
      return updated ?? null
    })
  }

  async deleteById(id: string, sender: string, sessionId?: string) {
    await changeAsAuthor(this.db, id, sender, sessionId, async (tx) => {
      await tx.delete(messages).where(and(eq(messages.id, id), eq(messages.authorId, sender)))
    })
  }

  async search(
    userId: string,
    query: string,
    options: {
      serverId?: string
      channelId?: string
      authorId?: string
      hasAttachment?: boolean
      limit: number
      offset: number
    },
  ) {
    const normalizedQuery = query.trim().toLocaleLowerCase()
    const pattern = `%${escapeLikePattern(normalizedQuery)}%`
    const conditions = [sql`lower(${messages.content}) LIKE ${pattern} ESCAPE '\\'`]
    conditions.push(
      inArray(messages.channelId, readableConversationIds(this.db, userId, options.serverId)),
    )
    if (options.channelId) {
      conditions.push(eq(messages.channelId, options.channelId))
    }
    if (options.authorId) {
      conditions.push(eq(messages.authorId, options.authorId))
    }
    if (options.hasAttachment) {
      conditions.push(
        exists(
          this.db
            .select({ x: attachments.id })
            .from(attachments)
            .where(eq(attachments.messageId, messages.id)),
        ),
      )
    }
    const { limit, offset } = options

    const rows = await this.db
      .select({
        message: messages,
        author: this.authorColumns,
      })
      .from(messages)
      .leftJoin(users, eq(messages.authorId, users.id))
      .where(and(...conditions))
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(limit + 1)
      .offset(offset)

    return rows.map((r) => ({
      ...r.message,
      author: r.author,
    }))
  }

  // Attachments
  async createAttachment(data: {
    messageId: string
    filename: string
    url: string
    contentType: string
    size: number
    width?: number
    height?: number
    workspaceNodeId?: string | null
    kind?: 'file' | 'image' | 'voice'
    durationMs?: number | null
    audioCodec?: string | null
    audioContainer?: string | null
    waveformPeaks?: number[] | null
    waveformVersion?: number | null
  }) {
    const result = await this.db.insert(attachments).values(data).returning()
    return result[0]
  }

  async getAttachments(messageId: string) {
    return this.db.select().from(attachments).where(eq(attachments.messageId, messageId))
  }

  async findAttachmentById(id: string) {
    const result = await this.db.select().from(attachments).where(eq(attachments.id, id)).limit(1)
    return result[0] ?? null
  }

  // Reactions
  async addReaction(messageId: string, userId: string, emoji: string) {
    const [reaction] = await this.db
      .insert(reactions)
      .values({ messageId, userId, emoji })
      .onConflictDoUpdate({
        target: [reactions.messageId, reactions.userId, reactions.emoji],
        set: { emoji },
      })
      .returning()
    if (!reaction) throw Object.assign(new Error('Reaction not recorded'), { status: 409 })
    return reaction
  }

  async removeReaction(messageId: string, userId: string, emoji: string) {
    await this.db
      .delete(reactions)
      .where(
        and(
          eq(reactions.messageId, messageId),
          eq(reactions.userId, userId),
          eq(reactions.emoji, emoji),
        ),
      )
  }

  async getReactions(messageId: string) {
    return this.db
      .select()
      .from(reactions)
      .where(eq(reactions.messageId, messageId))
      .orderBy(asc(reactions.createdAt), asc(reactions.id))
  }

  // Pins
  async setPinned(channelId: string, id: string, userId: string, pinned: boolean) {
    const [result] = await this.db
      .update(messages)
      .set({
        isPinned: pinned,
        updatedAt: sql`case when ${messages.isPinned} is distinct from ${pinned} then now() else ${messages.updatedAt} end`,
      })
      .where(
        and(
          eq(messages.id, id),
          eq(messages.channelId, channelId),
          inArray(messages.channelId, readableConversationIds(this.db, userId)),
        ),
      )
      .returning()
    return result
  }

  async findPinnedByChannelId(channelId: string, userId: string, limit: number, offset: number) {
    const rows = await this.db
      .select({
        message: messages,
        author: this.authorColumns,
      })
      .from(messages)
      .leftJoin(users, eq(messages.authorId, users.id))
      .where(
        and(
          eq(messages.channelId, channelId),
          eq(messages.isPinned, true),
          inArray(messages.channelId, readableConversationIds(this.db, userId)),
        ),
      )
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(limit + 1)
      .offset(offset)

    const msgList = rows.map((r) => ({ ...r.message, author: r.author }))

    // Batch-fetch attachments
    if (msgList.length > 0) {
      const msgIds = msgList.map((m) => m.id)
      const atts = await this.db
        .select()
        .from(attachments)
        .where(inArray(attachments.messageId, msgIds))
      const attMap = new Map<string, typeof atts>()
      for (const att of atts) {
        const list = attMap.get(att.messageId) ?? []
        list.push(att)
        attMap.set(att.messageId, list)
      }
      return msgList.map((m) => ({ ...m, attachments: attMap.get(m.id) ?? [] }))
    }

    return msgList.map((m) => ({ ...m, attachments: [] as (typeof attachments.$inferSelect)[] }))
  }

  // Threads
  async createThread(data: {
    name: string
    channelId: string
    parentMessageId: string
    creatorId: string
  }) {
    return this.db.transaction(async (tx) => {
      // All creates/reopens for this parent take the same lock. Historical
      // archived threads can coexist with a single active conversation.
      await this.lockParent(tx, data.parentMessageId, data.channelId)
      const [active] = await tx
        .select(this.threadColumns)
        .from(threads)
        .where(
          and(eq(threads.parentMessageId, data.parentMessageId), eq(threads.isArchived, false)),
        )
        .orderBy(asc(threads.createdAt), asc(threads.id))
        .limit(1)
      if (active) return active
      const [thread] = await tx.insert(threads).values(data).returning({ id: threads.id })
      if (!thread) throw new Error('Thread was not recorded')
      const [created] = await tx
        .select(this.threadColumns)
        .from(threads)
        .where(eq(threads.id, thread.id))
      return created ?? null
    })
  }

  private async lockParent(tx: DatabaseTransaction, id: string, channelId: string) {
    const [parent] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.id, id), eq(messages.channelId, channelId), isNull(messages.threadId)))
      .for('update')
    if (!parent) throw Object.assign(new Error('Parent message not found'), { status: 404 })
  }

  async findThreadById(id: string) {
    const result = await this.db
      .select(this.threadColumns)
      .from(threads)
      .where(eq(threads.id, id))
      .limit(1)
    return result[0] ?? null
  }

  async findThreadByParentMessageId(parentMessageId: string) {
    const result = await this.db
      .select(this.threadColumns)
      .from(threads)
      .where(and(eq(threads.parentMessageId, parentMessageId), eq(threads.isArchived, false)))
      .orderBy(asc(threads.createdAt), asc(threads.id))
      .limit(1)
    return result[0] ?? null
  }

  async moveRepliesToThread(parentMessageId: string, threadId: string) {
    const result = await this.db
      .update(messages)
      .set({ threadId, replyToId: null, updatedAt: new Date() })
      .where(
        and(
          eq(messages.replyToId, parentMessageId),
          isNull(messages.threadId),
          exists(
            this.db
              .select({ id: threads.id })
              .from(threads)
              .where(
                and(
                  eq(threads.id, threadId),
                  eq(threads.parentMessageId, parentMessageId),
                  eq(threads.isArchived, false),
                  eq(threads.channelId, messages.channelId),
                ),
              ),
          ),
        ),
      )
      .returning({ id: messages.id })
    return result.length
  }

  async findThreadsByChannelId(channelId: string) {
    return this.db
      .select(this.threadColumns)
      .from(threads)
      .where(and(eq(threads.channelId, channelId), eq(threads.isArchived, false)))
      .orderBy(desc(threads.updatedAt), desc(threads.createdAt))
  }

  async updateThread(id: string, data: Partial<{ name: string; isArchived: boolean }>) {
    return this.db.transaction(async (tx) => {
      if (data.isArchived === false) {
        const [thread] = await tx.select().from(threads).where(eq(threads.id, id))
        if (!thread) throw Object.assign(new Error('Thread not found'), { status: 404 })
        await this.lockParent(tx, thread.parentMessageId, thread.channelId)
        const [other] = await tx
          .select({ id: threads.id })
          .from(threads)
          .where(
            and(
              eq(threads.parentMessageId, thread.parentMessageId),
              eq(threads.isArchived, false),
              ne(threads.id, id),
            ),
          )
          .limit(1)
        if (other)
          throw Object.assign(new Error('Another thread is active'), {
            status: 409,
            code: 'ACTIVE_THREAD_EXISTS',
          })
      }
      const [row] = await tx
        .update(threads)
        .set({ ...data, updatedAt: new Date() })
        .where(eq(threads.id, id))
        .returning()
      if (!row) throw Object.assign(new Error('Thread not found'), { status: 404 })
      const [thread] = await tx.select(this.threadColumns).from(threads).where(eq(threads.id, id))
      return thread!
    })
  }

  async touchThread(id: string) {
    const result = await this.db
      .update(threads)
      .set({ updatedAt: new Date() })
      .where(eq(threads.id, id))
      .returning()
    const thread = result[0]
    return thread ? this.findThreadById(thread.id) : null
  }

  async deleteThread(id: string) {
    await this.db.delete(threads).where(eq(threads.id, id))
  }
}

function escapeLikePattern(value: string) {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`)
}
