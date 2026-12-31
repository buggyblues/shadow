import { createHash } from 'node:crypto'
import { type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'
import { releaseAttachments } from './project-attachments'
import { attachUpload, type MessageUpload } from '../../storage/services/message-files'
import { type ProjectChannels, projectSignal } from './project-channels'
import {
  forbidden,
  messageInput,
  ProjectError,
  type ProjectMessage,
  unavailable,
} from './project-services'

// Match Studio's public reference grammar. Never accept an origin, URL,
// arbitrary project id, file path, or client-provided preview metadata.
const studioId = z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,299}$/)
const referenceInput = z.object({ pageId: studioId, nodeId: studioId.optional() }).strict()
export const channelMessageInput = messageInput.extend({
  replyToId: z.string().uuid().toLowerCase().optional(),
  reference: referenceInput.optional(),
  mentionUserIds: z
    .array(z.string().uuid().toLowerCase())
    .min(1)
    .max(20)
    .refine((ids) => new Set(ids).size === ids.length)
    .optional(),
})
export const editMessageInput = messageInput.pick({ content: true }).extend({
  revision: z.number().int().positive().max(2147483647),
})
const cursor = z.string().uuid().toLowerCase().optional()
export const historyInput = z
  .object({
    before: cursor,
    after: cursor,
    around: cursor,
    q: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .refine((v) => !v.includes('\0'))
      .optional(),
    pinned: z.literal('true').optional(),
    thread: cursor,
  })
  .strict()
  .refine(({ before, after, around }) => [before, after, around].filter(Boolean).length <= 1)
  .refine(
    ({ around, q, pinned, thread }) => [around, q, pinned, thread].filter(Boolean).length <= 1,
  )
export const reactionInput = z.enum(['👍', '❤️', '🎉', '👀', '😂', '✅', '🔥', '🙏'])
type Reference = z.infer<typeof referenceInput>
type Send = z.infer<typeof channelMessageInput>
type Mention = { userId: string; name: string }
type Message = ProjectMessage & {
  channelId: string
  isPinned: boolean
  threadRootId: string
  replyCount: number
  attachments: { id: string; filename: string; contentType: string; size: number }[]
  revision: number
  editedAt: string | null
  deleted: boolean
  replyToId: string | null
  mentionUserIds: string[]
  mentions: Mention[]
  reference: Reference | null
  reactions: { emoji: string; count: number; mine: boolean }[]
}
type Existing = {
  id: string
  threadRootId: string
  authorId: string
  content: string
  revision: number
  deleted: boolean
  replyToId: string | null
  mentionUserIds: string[]
  reference: Reference | null
  digest: string | null
}

// A retry may arrive after an edit or withdrawal. Compare against the
// original request without retaining the withdrawn text in another column.
function digest(
  value: Pick<Existing, 'content' | 'replyToId' | 'reference' | 'mentionUserIds'>,
  upload?: MessageUpload,
) {
  const { content, replyToId, reference, mentionUserIds } = value
  return createHash('sha256')
    .update(
      JSON.stringify([
        content,
        replyToId,
        reference?.pageId,
        reference?.nodeId,
        mentionUserIds,
        ...(upload
          ? [upload.filename, upload.contentType, upload.entry.bytes, upload.entry.sha256]
          : []),
      ]),
    )
    .digest('hex')
}

const pageSize = 50
export class ProjectMessages {
  constructor(
    private readonly project: ProjectChannels,
    private readonly channel: string,
  ) {}
  private async validReferences(refs: Reference[]) {
    if (!refs.length) return new Set<number>()
    const { tx, key } = this.project
    const rows = await tx.execute<{ idx: number }>(sql`
      SELECT (r.i-1)::int AS idx
      FROM jsonb_array_elements(${JSON.stringify(refs)}::jsonb) WITH ORDINALITY AS r(ref,i)
      JOIN application_pages_v1 p ON p.project_id=${key} AND p.id=r.ref->>'pageId'
      WHERE NOT (r.ref ? 'nodeId') OR EXISTS (
        SELECT 1 FROM application_placements_v1 n
        WHERE n.project_id=p.project_id AND n.page_id=p.id AND n.id=r.ref->>'nodeId')`)
    return new Set(rows.map((r) => r.idx))
  }

  // Select a bounded window before resolving authors, reactions or references.
  // The numeric ordering key and request digest never leave the service.
  private async load(window: SQL) {
    const { tx, user, key } = this.project
    const rows = await tx.execute<Omit<Message, 'mentions'>>(sql`
      WITH page AS MATERIALIZED (${window}), roots AS (
        SELECT DISTINCT channel_id,coalesce(project_thread_root_id,id) AS root FROM page
      ), reply_counts AS (
        SELECT roots.root,count(*)::int AS total FROM roots JOIN messages r
          ON r.channel_id=roots.channel_id AND r.project_thread_root_id=roots.root
          AND r.project_deleted_at IS NULL GROUP BY roots.root
      )
      SELECT m.id,m.author_id AS "authorId",coalesce(p.payload->>'name','') AS name,
        m.content,m.created_at AS "createdAt",${this.channel}::text AS "channelId",
        m.is_pinned AS "isPinned",coalesce(m.project_thread_root_id,m.id) AS "threadRootId",
        coalesce(counts.total,0) AS "replyCount",
        coalesce((SELECT jsonb_agg(jsonb_build_object('id',a.id,'filename',a.filename,
          'contentType',a.content_type,'size',a.size) ORDER BY a.id)
          FROM attachments a JOIN project_attachment_objects o ON o.attachment_id=a.id AND o.user_id=m.author_id
          WHERE a.message_id=m.id AND m.project_deleted_at IS NULL),'[]'::jsonb) AS attachments,
        m.project_revision AS revision,m.project_deleted_at IS NOT NULL AS deleted,
        CASE WHEN m.is_edited THEN m.updated_at END AS "editedAt",
        m.reply_to_id AS "replyToId",m.project_reference AS reference,to_jsonb(m.project_mentions) AS "mentionUserIds",
        coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.emoji) FROM (
          SELECT emoji,count(*)::int AS count,bool_or(user_id=${user}::uuid) AS mine
          FROM reactions WHERE message_id=m.id GROUP BY emoji
        ) r),'[]'::jsonb) AS reactions
      FROM page m LEFT JOIN platform_creators p ON p.id=m.author_id::text
      LEFT JOIN reply_counts counts ON counts.root=coalesce(m.project_thread_root_id,m.id)
      ORDER BY m.project_position`)
    const refs = rows.flatMap((m) => (m.reference ? [m.reference] : []))
    const valid = await this.validReferences(refs)
    const ids = [...new Set(rows.flatMap((m) => m.mentionUserIds))]
    const names = new Map<string, Mention>()
    if (ids.length) {
      const active = await tx.execute<Mention>(sql`
        SELECT a.actor_id AS "userId",p.payload->>'name' AS name
        FROM studio_service_access_v1 a JOIN platform_creators p ON p.id=a.actor_id
        WHERE a.project_key=${key} AND a.actor_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`)
      for (const person of active) names.set(person.userId, person)
    }
    let index = 0
    return rows.map((m): Message => {
      const mentionUserIds = m.mentionUserIds.filter((id) => names.has(id))
      return {
        ...m,
        mentionUserIds,
        mentions: mentionUserIds.map((id) => names.get(id)!),
        reference: m.reference && valid.has(index++) ? m.reference : null,
      }
    })
  }
  private async one(room: string, id: string) {
    const rows = await this.load(sql`SELECT * FROM messages WHERE channel_id=${room}::uuid
      AND id=${id}::uuid AND project_position IS NOT NULL`)
    return rows[0] ?? unavailable()
  }
  private async existing(room: string, where: SQL) {
    const [row] = await this.project.tx.execute<Existing>(sql`
      SELECT id,author_id AS "authorId",content,project_input_hash AS digest,coalesce(project_thread_root_id,id) AS "threadRootId",
        project_revision AS revision,project_deleted_at IS NOT NULL AS deleted,
        reply_to_id AS "replyToId",project_reference AS reference,to_jsonb(project_mentions) AS "mentionUserIds"
      FROM messages WHERE channel_id=${room}::uuid AND project_position IS NOT NULL AND ${where}`)
    return row
  }
  async history({ before, after, around, q, pinned, thread }: z.infer<typeof historyInput>) {
    const room = await this.project.room(this.channel)
    const empty = { items: [] as Message[], nextCursor: null, nextAfter: null }
    if (!room) return around || thread ? unavailable() : empty
    let filter = sql``
    if (thread) {
      const target = (await this.existing(room, sql`id=${thread}::uuid`)) ?? unavailable()
      filter = sql`AND (id=${target.threadRootId}::uuid OR project_thread_root_id=${target.threadRootId}::uuid)`
    } else if (pinned) filter = sql`AND is_pinned AND project_deleted_at IS NULL`
    else if (q)
      filter = sql`AND project_deleted_at IS NULL AND (strpos(lower(content),lower(${q}))>0
      OR EXISTS (SELECT 1 FROM attachments a JOIN project_attachment_objects o ON o.attachment_id=a.id
        WHERE a.message_id=messages.id AND o.user_id=messages.author_id AND strpos(lower(a.filename),lower(${q}))>0))`
    const base = sql`SELECT * FROM messages WHERE channel_id=${room}::uuid AND project_position IS NOT NULL ${filter}`
    const id = before ?? after ?? around
    const position = sql`(SELECT project_position FROM messages WHERE channel_id=${room}::uuid AND id=${id ?? null}::uuid)`
    const window = around
      ? sql`(${base} AND project_position<${position} ORDER BY project_position DESC LIMIT 25)
        UNION ALL (${base} AND project_position>=${position} ORDER BY project_position LIMIT 25)`
      : after
        ? sql`${base} AND project_position>${position} ORDER BY project_position LIMIT ${pageSize}`
        : sql`${base} ${before ? sql`AND project_position<${position}` : sql``}
        ORDER BY project_position DESC LIMIT ${pageSize}`
    const items = await this.load(window)
    if (!items.length) return around ? unavailable() : empty
    const first = items[0]!.id,
      last = items[items.length - 1]!.id
    const [more] = await this.project.tx.execute<{ older: boolean; newer: boolean }>(sql`
      SELECT EXISTS(${base} AND project_position<(SELECT project_position FROM messages WHERE id=${first}::uuid)) AS older,
        EXISTS(${base} AND project_position>(SELECT project_position FROM messages WHERE id=${last}::uuid)) AS newer`)
    return { items, nextCursor: more?.older ? first : null, nextAfter: more?.newer ? last : null }
  }
  async read(through: string) {
    const { user, tx } = this.project
    const room = await this.project.room(this.channel)
    if (!room) return { changed: 0 }
    const [result] = await tx.execute<{ changed: number }>(sql`
      WITH cursor AS (
        SELECT r.channel_id,r.user_id,r.through_position AS previous,seen.project_position AS next
        FROM project_channel_reads r JOIN messages seen ON seen.channel_id=r.channel_id AND seen.id=${through}::uuid
        WHERE r.channel_id=${room}::uuid AND r.user_id=${user}::uuid AND seen.project_position>r.through_position
        FOR UPDATE OF r
      ), advanced AS (
        UPDATE project_channel_reads r SET through_position=c.next FROM cursor c
        WHERE r.channel_id=c.channel_id AND r.user_id=c.user_id
        RETURNING c.previous,c.next
      )
      SELECT count(*)::int AS changed FROM messages m JOIN advanced a
        ON m.project_position>a.previous AND m.project_position<=a.next
      WHERE m.channel_id=${room}::uuid AND m.author_id<>${user}::uuid AND m.project_deleted_at IS NULL`)
    if (result?.changed) await tx.execute(sql`SELECT ${projectSignal(sql`${user}`)}`)
    return { changed: result?.changed ?? 0 }
  }
  async send(input: Send, upload?: MessageUpload) {
    const { key, user, tx } = this.project
    const room = (await this.project.room(this.channel, 'create')) ?? unavailable()
    const { clientId, content } = input
    const replyToId = input.replyToId ?? null,
      reference = input.reference ?? null
    const mentionUserIds = input.mentionUserIds ?? []
    const hash = digest({ content, replyToId, reference, mentionUserIds }, upload)
    const prior = await this.existing(
      room,
      sql`author_id=${user}::uuid AND project_request_id=${clientId}::uuid`,
    )
    if (prior) {
      if ((prior.digest ?? digest(prior)) !== hash)
        throw new ProjectError(409, 'CLIENT_ID_CONFLICT')
      return this.one(room, prior.id)
    }
    const notify = new Map<string, 'project.reply' | 'project.mention'>()
    if (mentionUserIds.length) {
      const matches = await tx.execute<{
        actor_id: string
      }>(sql`SELECT actor_id FROM studio_service_access_v1
        WHERE project_key=${key} AND actor_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(mentionUserIds)}::jsonb))`)
      if (matches.length !== mentionUserIds.length) unavailable()
      for (const { actor_id } of matches)
        if (actor_id !== user) notify.set(actor_id, 'project.mention')
    }
    let root: string | null = null
    if (replyToId) {
      const parent = await this.existing(room, sql`id=${replyToId}::uuid`)
      if (!parent || parent.deleted) unavailable()
      root = parent.threadRootId
      if (parent.authorId !== user) notify.set(parent.authorId, 'project.reply')
    }
    if (reference && !(await this.validReferences([reference])).size) unavailable()
    const [row] = await tx.execute<{ id: string }>(sql`
      INSERT INTO messages(channel_id,author_id,project_request_id,content,created_at,reply_to_id,
        project_input_hash,project_reference,project_mentions,project_thread_root_id,project_position)
      VALUES(${room}::uuid,${user}::uuid,${clientId}::uuid,${content},clock_timestamp(),${replyToId}::uuid,
        ${hash},${reference ? JSON.stringify(reference) : null}::jsonb,
        ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(mentionUserIds)}::jsonb)::uuid),${root}::uuid,
        coalesce((SELECT max(project_position) FROM messages WHERE channel_id=${room}::uuid AND project_position IS NOT NULL),0)+1)
      RETURNING id`)
    if (!row) throw Error('Project receipt unavailable')
    if (upload) await attachUpload(tx, user, row.id, upload)
    await tx.execute(
      sql`UPDATE channels SET last_message_at=clock_timestamp() WHERE id=${room}::uuid`,
    )
    // No per-message inbox fan-out. Initialize a reader once, just before
    // their first incoming message, and advance it only by explicit receipts.
    await tx.execute(sql`
      WITH audience AS (
        SELECT actor_id AS recipient FROM studio_service_access_v1 WHERE project_key=${key}
      ), first_incoming AS (
        INSERT INTO project_channel_reads(channel_id,user_id,through_position)
        SELECT m.channel_id,a.recipient::uuid,m.project_position-1 FROM audience a
        JOIN messages m ON m.id=${row.id}::uuid
        WHERE a.recipient<>${user} AND NOT EXISTS (SELECT 1 FROM project_channel_reads r
          WHERE r.channel_id=m.channel_id AND r.user_id=a.recipient::uuid)
        ON CONFLICT DO NOTHING
      ) SELECT ${projectSignal(sql`recipient`)} FROM audience`)
    // Explicit references only. A reply takes precedence over a mention.
    // Use deterministic lock ordering for simultaneous cross-channel replies.
    for (const recipient of [...notify.keys()].sort())
      await tx.execute(sql`SELECT deliver_project_notification_v1(
        ${recipient}::text,${user}::text,${notify.get(recipient)!}::text,${row.id}::text)
        WHERE NOT EXISTS(SELECT FROM project_channel_mutes WHERE user_id=${recipient}::uuid AND channel_id=${room}::uuid)`)
    return this.one(room, row.id)
  }
  async update(id: string, input: z.infer<typeof editMessageInput> | null) {
    const { user, role, tx } = this.project
    const room = (await this.project.room(this.channel, 'write')) ?? unavailable()
    const message = (await this.existing(room, sql`id=${id}::uuid`)) ?? unavailable()
    if (message.authorId !== user && (input || role !== 'owner')) forbidden()
    if (message.deleted) return input ? unavailable() : this.one(room, id)
    if (input && (await tx.execute(sql`SELECT 1 FROM polls WHERE message_id=${id}::uuid`)).length)
      throw new ProjectError(409, 'POLL_IMMUTABLE')
    if (input && message.revision !== input.revision)
      throw new ProjectError(409, 'MESSAGE_REVISION_CONFLICT')
    if (input && input.content === message.content) return this.one(room, id)
    const hash = message.digest ?? digest(message)
    if (input) {
      await tx.execute(sql`UPDATE messages SET content=${input.content},project_input_hash=${hash},
        is_edited=true,updated_at=clock_timestamp(),project_revision=project_revision+1
        WHERE channel_id=${room}::uuid AND id=${id}::uuid`)
    } else {
      await releaseAttachments(tx, room, id)
      await tx.execute(sql`UPDATE messages SET content='',project_reference=NULL,reply_to_id=NULL,project_mentions='{}',
        is_edited=false,is_pinned=false,project_input_hash=${hash},project_deleted_at=clock_timestamp(),
        updated_at=clock_timestamp(),project_revision=project_revision+1
        WHERE channel_id=${room}::uuid AND id=${id}::uuid`)
      await tx.execute(sql`DELETE FROM reactions WHERE message_id=${id}::uuid`)
    }
    await this.project.invalidate({ room, messageId: id, remove: !input })
    return this.one(room, id)
  }
  async pin(id: string, enabled: boolean) {
    const { role, tx } = this.project
    if (role === 'viewer') forbidden()
    const room = (await this.project.room(this.channel, 'write')) ?? unavailable()
    const changed = await tx.execute(sql`
      UPDATE messages SET is_pinned=${enabled} WHERE channel_id=${room}::uuid AND id=${id}::uuid
        AND project_position IS NOT NULL AND project_deleted_at IS NULL AND is_pinned<>${enabled} RETURNING id`)
    const message = await this.one(room, id)
    if (message.deleted) unavailable()
    if (changed.length) await this.project.invalidate()
    return message
  }
  async react(id: string, emoji: z.infer<typeof reactionInput>, enabled: boolean) {
    const { user, tx } = this.project
    const room = (await this.project.room(this.channel, 'write')) ?? unavailable()
    const message = await this.existing(room, sql`id=${id}::uuid AND project_deleted_at IS NULL`)
    if (!message) unavailable()
    const changes = enabled
      ? await tx.execute(sql`INSERT INTO reactions(message_id,user_id,emoji) VALUES(${id}::uuid,${user}::uuid,${emoji})
        ON CONFLICT DO NOTHING RETURNING id`)
      : await tx.execute(
          sql`DELETE FROM reactions WHERE message_id=${id}::uuid AND user_id=${user}::uuid AND emoji=${emoji} RETURNING id`,
        )
    if (changes.length) await this.project.invalidate()
    return this.one(room, id)
  }
}
