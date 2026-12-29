import { randomUUID } from 'node:crypto'
import { type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'
import { releaseAttachments } from './project-attachments'
import {
  forbidden,
  ProjectError,
  type ProjectQuery,
  type ProjectRole,
  unavailable,
} from './project-services'

export const general = 'general'
const limit = 100
const name = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine((s) => !/[\x00-\x1f\x7f]/.test(s))
const topic = z
  .string()
  .trim()
  .max(500)
  .refine((s) => !s.includes('\0'))
  .nullable()
export const channelInput = z.object({ name, topic: topic.optional() }).strict()
export const channelPatch = channelInput
  .partial()
  .refine((v) => v.name !== undefined || v.topic !== undefined)
export const channelKey = z.literal(general).or(z.string().uuid().toLowerCase())
export const memberQuery = z
  .object({
    after: z.string().uuid().optional(),
    limit: z
      .string()
      .regex(/^(?:[1-9][0-9]?|100)$/)
      .default('50')
      .transform(Number),
  })
  .strict()

type Channel = {
  id: string
  name: string
  topic: string | null
  position: number
  isDefault: boolean
  unread: number
  lastMessageAt: string | null
}
const virtualDefault: Channel = {
  id: general,
  name: general,
  topic: null,
  position: 0,
  isDefault: true,
  unread: 0,
  lastMessageAt: null,
}

// Share the account service's per-schema listener, but keep channel changes
// separate from inbox events. PostgreSQL delivers only on commit, including
// to other API replicas. Never send a project ID or message in this signal.
export const projectSignal = (recipient: SQL) => sql`pg_notify(
  'notification_'||left(encode(sha256(convert_to(current_schema(),'UTF8')),'hex'),40),
  'project:'||encode(sha256(convert_to(${recipient}::text,'UTF8')),'hex')
)`

// Created per authorized transaction. Nothing is emitted until it commits.
// Project channels inherit project access. Community membership, friendships and
// canvas-only grants do not confer it. A team space ID is not a project ID.
export class ProjectChannels {
  constructor(
    readonly tx: ProjectQuery,
    readonly key: string,
    readonly user: string,
    readonly role: ProjectRole,
  ) {}
  async invalidate(inbox?: { room: string; messageId?: string; remove: boolean }) {
    await this.tx.execute(sql`
      SELECT ${projectSignal(sql`actor_id`)} FROM studio_service_access_v1 WHERE project_key=${this.key}`)
    if (!inbox) return
    // The center resolves author, channel and text from the current source.
    // Editing a preview invalidates it without creating a new unread entry.
    // A withdrawn parent also invalidates its replies for the parent author.
    const { room, messageId, remove } = inbox
    const affected = sql`e.kind IN ('project.reply','project.mention')
      AND e.resource_id=m.id::text AND m.channel_id=${room}::uuid AND m.project_position IS NOT NULL`
    if (remove) {
      await this.tx.execute(sql`DELETE FROM notification_entries e USING messages m
        WHERE ${affected} ${
          messageId
            ? sql`AND (m.id=${messageId}::uuid OR
          (e.kind='project.reply' AND m.reply_to_id=${messageId}::uuid))`
            : sql``
        }`)
    } else {
      await this.tx.execute(sql`
        SELECT signal_notification_recipient_v1(recipient::text) FROM (
          SELECT DISTINCT e.recipient_id AS recipient FROM notification_entries e JOIN messages m ON ${affected}
          JOIN studio_service_access_v1 a ON a.project_key=${this.key} AND a.actor_id=e.recipient_id::text
          ${messageId ? sql`WHERE m.id=${messageId}::uuid` : sql``}
        ) audience`)
    }
  }
  async members({ after, limit }: z.infer<typeof memberQuery>) {
    const rows = await this.tx.execute<{
      userId: string
      name: string
      role: ProjectRole
      avatarUrl: string | null
    }>(sql`
      SELECT a.actor_id AS "userId",a.role,p.payload->>'name' AS name,p.payload->>'avatarUrl' AS "avatarUrl"
      FROM studio_service_access_v1 a JOIN platform_creators p ON p.id=a.actor_id
      WHERE a.project_key=${this.key} AND a.actor_id>${after?.toLowerCase() ?? ''}
      ORDER BY a.actor_id LIMIT ${limit + 1}`)
    return {
      items: rows.slice(0, limit),
      nextCursor: rows.length > limit ? rows[limit - 1]!.userId : null,
    }
  }
  async list() {
    const items = Array.from(
      await this.tx.execute<Channel>(sql`
      SELECT c.project_channel_key AS id,c.name,c.topic,c.position,c.project_channel_key='general' AS "isDefault",
       c.last_message_at AS "lastMessageAt",count(m.id)::int AS unread
      FROM channels c LEFT JOIN project_channel_reads r ON r.channel_id=c.id AND r.user_id=${this.user}::uuid
      LEFT JOIN messages m ON m.channel_id=c.id AND m.project_position>r.through_position
        AND m.author_id<>r.user_id AND m.project_deleted_at IS NULL
      WHERE c.kind='project' AND c.project_key=${this.key} AND NOT c.is_archived
      GROUP BY c.id ORDER BY "isDefault" DESC,c.position,c.id`),
    )
    // GET does not create any DB rows. The first send or channel creation
    // materializes this same key, so links and pending drafts remain valid.
    if (!items.some((c) => c.isDefault)) items.unshift(virtualDefault)
    return { items, defaultChannelId: general, canManage: this.role !== 'viewer' }
  }
  async room(channel: string, mode: 'read' | 'write' | 'create' = 'read') {
    const find = () =>
      this.tx.execute<{ id: string }>(sql`
      SELECT id FROM channels WHERE kind='project' AND project_key=${this.key} AND project_channel_key=${channel}
        AND NOT is_archived ${mode === 'read' ? sql`FOR SHARE` : sql`FOR UPDATE`}`)
    const [room] = await find()
    if (room) return room.id
    if (channel !== general) return unavailable()
    if (mode === 'read') return null
    if (mode !== 'create') return unavailable()
    await this.tx.execute(sql`INSERT INTO channels(kind,name,is_private,project_key,project_channel_key)
      VALUES('project','general',true,${this.key},'general') ON CONFLICT DO NOTHING`)
    const [created] = await find()
    return created?.id ?? unavailable()
  }
  async create(input: z.infer<typeof channelInput>) {
    if (this.role === 'viewer') forbidden()
    // All channel management locks general first. Two managers at the limit
    // cannot both reserve the last slot, or take conflicting names.
    await this.room(general, 'create')
    const [row] = await this.tx.execute<{ size: number; position: number }>(sql`
      SELECT count(*)::int AS size,coalesce(max(position),0)+1 AS position
      FROM channels WHERE kind='project' AND project_key=${this.key} AND NOT is_archived`)
    if (!row || row.size >= limit) throw new ProjectError(409, 'CHANNEL_LIMIT_REACHED')
    const id = randomUUID()
    const inserted = await this.tx.execute(sql`
      INSERT INTO channels(id,kind,name,topic,position,is_private,project_key,project_channel_key)
      VALUES(${id}::uuid,'project',${input.name},${input.topic || null},${row.position},true,${this.key},${id})
      ON CONFLICT DO NOTHING RETURNING id`)
    if (!inserted.length) throw new ProjectError(409, 'CHANNEL_NAME_CONFLICT')
    await this.invalidate()
    return {
      id,
      name: input.name,
      topic: input.topic || null,
      position: row.position,
      isDefault: false,
      unread: 0,
      lastMessageAt: null,
    }
  }
  async manage(channel: string, input: z.infer<typeof channelPatch> | null) {
    if (this.role === 'viewer') forbidden()
    if (channel === general) throw new ProjectError(409, 'DEFAULT_CHANNEL_PROTECTED')
    await this.room(general, 'create')
    const room = (await this.room(channel, 'write')) ?? unavailable()
    if (!input) {
      await releaseAttachments(this.tx, room)
      await this.tx.execute(sql`UPDATE channels SET is_archived=true,archived_by=${this.user},
        archived_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=${room}::uuid`)
      await this.invalidate({ room, remove: true })
      return { archived: true }
    }
    if (input.name !== undefined) {
      const duplicate =
        await this.tx.execute(sql`SELECT 1 FROM channels WHERE kind='project' AND project_key=${this.key}
        AND NOT is_archived AND id<>${room}::uuid AND lower(btrim(name))=lower(${input.name})`)
      if (duplicate.length) throw new ProjectError(409, 'CHANNEL_NAME_CONFLICT')
    }
    await this.tx.execute(sql`UPDATE channels SET name=coalesce(${input.name ?? null},name),
      topic=${input.topic === undefined ? sql`topic` : sql`${input.topic || null}`},updated_at=clock_timestamp()
      WHERE id=${room}::uuid`)
    await this.invalidate({ room, remove: false })
    return (await this.list()).items.find((item) => item.id === channel) ?? unavailable()
  }
}
