import { PollBallot } from '../../messaging/services/poll.service'
import { randomUUID } from 'node:crypto'
import { triggerPolicy } from '../../agents/services/agent-trigger.service'
import { enqueueTurn } from './project-agent.service'
import { turnInput } from '../../../lib/project-agent'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { type ProjectChannels, projectSignal } from './project-channels'
import { ProjectMessages } from './project-messages'
import { ProjectError, unavailable } from './project-services'

export const pollInput = z
  .object({
    clientId: z.string().uuid(),
    question: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .regex(/^[^\r\n\x00]+$/)
      .refine((v) => !v.includes('```')),
    answers: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(55)
          .regex(/^[^\r\n\x00]+$/)
          .refine((v) => !v.includes('```')),
      )
      .min(2)
      .max(10),
    multiple: z.boolean(),
    replyToId: z.string().uuid().optional(),
  })
  .strict()

// Resolved only inside withProject. Channel keys, including general, are never physical room IDs.
export class ProjectIM {
  constructor(readonly project: ProjectChannels) {}
  async readAll() {
    const { tx, user, key } = this.project
    const [row] = await tx.execute<{ changed: number }>(sql`
 WITH cursors AS (
 SELECT r.channel_id,r.through_position AS previous,
 (SELECT max(project_position) FROM messages WHERE channel_id=c.id) AS latest
 FROM channels c JOIN project_channel_reads r ON c.id=r.channel_id
 WHERE c.project_key=${key} AND c.kind='project' AND NOT c.is_archived AND r.user_id=${user}::uuid
 ORDER BY r.channel_id FOR UPDATE OF r
 ), moved AS (
 UPDATE project_channel_reads r SET through_position=a.latest FROM cursors a
 WHERE a.channel_id=r.channel_id AND r.user_id=${user}::uuid AND a.latest>r.through_position
 RETURNING r.channel_id,a.previous,a.latest)
 SELECT count(*)::int AS changed FROM moved a JOIN messages m ON m.channel_id=a.channel_id
 WHERE m.project_position>a.previous AND m.project_position<=a.latest AND m.author_id<>${user}::uuid AND m.project_deleted_at IS NULL`)
    if (row?.changed) await this.signal()
    return { changed: row?.changed ?? 0 }
  }
  async signal() {
    await this.project.tx.execute(sql`SELECT ${projectSignal(sql`${this.project.user}`)}`)
  }
  async preferences() {
    const { tx, user, key } = this.project
    const muted = await tx.execute<{ id: string }>(
      sql`SELECT c.project_channel_key AS id FROM project_channel_mutes s JOIN channels c ON c.id=s.channel_id WHERE s.user_id=${user}::uuid AND c.project_key=${key} AND c.kind='project' AND NOT c.is_archived`,
    )
    const bookmarks =
      await tx.execute(sql`SELECT m.id,c.project_key AS "projectId",c.project_channel_key AS "channelId",c.name AS "channelName",m.author_id AS "authorId",coalesce(p.payload->>'name','') AS "authorName",m.content,m.created_at AS "createdAt",b.saved_at AS "savedAt"
 FROM project_bookmarks b JOIN messages m ON m.id=b.message_id JOIN channels c ON c.id=m.channel_id LEFT JOIN platform_creators p ON p.id=m.author_id::text
 WHERE b.user_id=${user}::uuid AND c.project_key=${key} AND c.kind='project' AND NOT c.is_archived AND m.project_position IS NOT NULL AND m.project_deleted_at IS NULL ORDER BY b.saved_at DESC,m.id LIMIT 200`)
    return { muted: muted.map((r) => r.id), bookmarks: Array.from(bookmarks) }
  }
  async message(channel: string, id: string, write = false) {
    const room = await this.project.room(channel, write ? 'write' : 'read')
    if (!room) return unavailable()
    const [message] = await this.project.tx.execute<{
      author: string
      content: string
      revision: number
    }>(
      sql`SELECT author_id AS author,content,project_revision AS revision FROM messages WHERE channel_id=${room}::uuid AND id=${id}::uuid AND project_position IS NOT NULL AND project_deleted_at IS NULL`,
    )
    if (!message) return unavailable()
    return { room, ...message }
  }
  async preference(channel: string, enabled: boolean, id?: string) {
    const { tx, user } = this.project
    if (id) {
      await this.message(channel, id, true)
      await tx.execute(
        enabled
          ? sql`INSERT INTO project_bookmarks(user_id,message_id) VALUES(${user}::uuid,${id}::uuid) ON CONFLICT DO NOTHING`
          : sql`DELETE FROM project_bookmarks WHERE user_id=${user}::uuid AND message_id=${id}::uuid`,
      )
    } else {
      const room = await this.project.room(channel, 'create')
      await tx.execute(
        enabled
          ? sql`INSERT INTO project_channel_mutes VALUES(${user}::uuid,${room}::uuid) ON CONFLICT DO NOTHING`
          : sql`DELETE FROM project_channel_mutes WHERE user_id=${user}::uuid AND channel_id=${room}::uuid`,
      )
    }
    await this.signal()
    return { enabled }
  }
  async reactors(channel: string, id: string, emoji: string) {
    await this.message(channel, id)
    const { tx, key } = this.project
    const rows = await tx.execute(
      sql`SELECT r.user_id AS "userId",p.payload->>'name' AS name FROM reactions r JOIN platform_creators p ON p.id=r.user_id::text JOIN studio_service_access_v1 a ON a.actor_id=p.id AND a.project_key=${key} WHERE r.message_id=${id}::uuid AND r.emoji=${emoji} ORDER BY name,r.user_id LIMIT 100`,
    )
    return { items: Array.from(rows) }
  }
  async createPoll(channel: string, input: z.infer<typeof pollInput>) {
    const { tx, user } = this.project
    const { question, answers, multiple, clientId } = input
    const content = [
      '```poll' + (multiple ? '' : ' single'),
      question,
      ...answers.map((a) => '- ' + a),
      '```',
    ].join('\n')
    const msg = await new ProjectMessages(this.project, channel).send({
      clientId,
      content,
      replyToId: input.replyToId,
    })
    if (msg.deleted) return unavailable()
    const room = await this.project.room(channel)
    const [poll] = await tx.execute<{ id: string }>(
      sql`INSERT INTO polls(message_id,channel_id,creator_id,question,allow_multiselect,expires_at) VALUES(${msg.id}::uuid,${room}::uuid,${user}::uuid,${question},${multiple},now()+interval '7 days') ON CONFLICT(message_id) DO NOTHING RETURNING id`,
    )
    if (poll)
      await tx.execute(
        sql`INSERT INTO poll_options(poll_id,answer_id,text) SELECT ${poll.id}::uuid,ordinality,value FROM jsonb_array_elements_text(${JSON.stringify(answers)}::jsonb) WITH ORDINALITY`,
      )
    return msg
  }
  async action(channel: string, id: string, input?: { action: number; revision: number }) {
    const { content, revision } = await this.message(channel, id, !!input)
    const { tx, user } = this.project
    const block = 'actions:' + revision
    const [prior] = await tx.execute<{ action: string }>(
      sql`SELECT action_id AS action FROM message_interactive_submissions WHERE source_message_id=${id}::uuid AND user_id=${user}::uuid AND block_id=${block}`,
    )
    if (input && input.revision !== revision)
      throw new ProjectError(409, 'MESSAGE_REVISION_CONFLICT')
    if (!input || prior) return { action: prior ? Number(prior.action) : null }
    const lines = content
      .match(/\x60{3}actions\s*\n([\s\S]*?)\x60{3}/i)?.[1]
      ?.split(/\r?\n/)
      .map((s) => s.replace(/^[-*•]\s*/, '').trim())
      .filter(Boolean)
    const [label, command] = lines?.[input.action]?.split('|').map((s) => s.trim()) ?? []
    if (!label) return unavailable()
    const value = command || label
    const response = await new ProjectMessages(this.project, channel).send({
      clientId: randomUUID(),
      replyToId: id,
      content: value,
    })
    await tx.execute(
      sql`INSERT INTO message_interactive_submissions(source_message_id,user_id,block_id,action_id,value,response_message_id) VALUES(${id}::uuid,${user}::uuid,${block},${String(input.action)},${value},${response.id}::uuid)`,
    )
    return { action: input.action }
  }
  async computer() {
    const { tx, key, user } = this.project
    const [row] = await tx.execute<{ id: string }>(
      sql`SELECT c.id FROM project_computers pc JOIN cloud_computers c ON c.id=pc.computer_id AND c.user_id=pc.user_id WHERE pc.project_key=${key} AND pc.user_id=${user}::uuid AND c.destroyed_at IS NULL AND c.workspace_id IS NOT NULL`,
    )
    return row?.id
  }
  async botEnabled() {
    return !!(triggerPolicy()(this.project.user) && (await this.computer()))
  }
  async agent(channel: string, id: string, start: boolean) {
    const { user, tx } = this.project
    const { author, content } = await this.message(channel, id)
    if (author !== user) return unavailable()
    const computer = await this.computer()
    if (!computer) return unavailable()
    if (start) {
      const release = triggerPolicy()(user)
      if (!release) return unavailable()
      const result = await enqueueTurn(tx, user, computer, release, undefined, {
        origin: 'im',
        clientId: id,
        messageId: id,
        text: turnInput.shape.text.parse(content),
      })
      if (result.error) throw new ProjectError(409, 'AGENT_UNAVAILABLE')
    }
    const [row] = await tx.execute<{ status: string; reply: string; activity: string }>(
      sql`SELECT status,reply,activity FROM cloud_agent_turns WHERE user_id=${user}::uuid AND computer_id=${computer}::uuid AND message_id=${id}::uuid AND client_id=${id}::uuid AND origin='im' AND input=${content}`,
    )
    return row ?? { status: 'idle', reply: '', activity: '' }
  }
  async poll(channel: string, id: string, change?: { choices: number[] } | { close: true }) {
    const { tx, user, role } = this.project
    const { room } = await this.message(channel, id, !!change)
    const [poll] = await tx.execute<{ id: string }>(
      sql`SELECT id FROM polls WHERE message_id=${id}::uuid AND channel_id=${room}::uuid FOR UPDATE`,
    )
    if (!poll) return unavailable()
    const ballot = PollBallot.inTransaction(tx)
    const permissions = { canManage: role === 'owner' }
    if (change && 'choices' in change) {
      if (!(await ballot.validChoices(poll.id, change.choices)))
        throw new ProjectError(400, 'INVALID_CHOICES')
    }
    try {
      const state = !change
        ? await ballot.getForMessage(id, user, permissions)
        : 'close' in change
          ? await ballot.end(id, user, permissions)
          : await ballot.voteAsMember(id, user, { answerIds: change.choices }, permissions)
      if (!state) return unavailable()
      if (change) await this.project.invalidate()
      return {
        id: state.id,
        multiple: state.allowMultiselect,
        closed: state.status === 'ended',
        options: state.options.map((o) => ({
          answer: o.answerId,
          text: o.text,
          count: o.voteCount,
          mine: o.votedByViewer,
        })),
      }
    } catch (error) {
      const status = (error as { status?: number }).status
      if (status === 400 || status === 403 || status === 409)
        throw new ProjectError(status, 'POLL_ACTION_REJECTED')
      throw error
    }
  }
}
