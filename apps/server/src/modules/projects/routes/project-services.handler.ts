import { sql } from 'drizzle-orm'
import { SafeHttpClient } from '../../../infrastructure/safe-http-client'
import { logger } from '../../../infrastructure/logger'
import {
  serverTranscriptConfig,
  transcribeWithProvider,
} from '../../messaging/services/voice-message.service'
import { ProjectIM, pollInput } from '../services/project-im'
import {
  projectVoiceAvailable,
  issueProjectVoice,
  projectVoiceIds,
} from '../../messaging/services/voice-channel.service'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { Database } from '../../../db'
import { WorkspaceStorageError } from '../../../lib/workspace-objects'
import { createRateLimitMiddleware } from '../../../middleware/rate-limit.middleware'
import { downloadAttachment } from '../services/project-attachments'
import {
  channelInput,
  channelKey,
  channelPatch,
  memberQuery,
  ProjectChannels,
} from '../services/project-channels'
import {
  channelMessageInput,
  editMessageInput,
  historyInput,
  ProjectMessages,
  reactionInput,
} from '../services/project-messages'
import {
  associateComputer,
  directoryInput,
  listProjectServices,
  machineInput,
  ProjectError,
  projectKey,
  projectServicesReady,
  withProject,
} from '../services/project-services'
import { MessageFileError } from '../../storage/services/message-files'
import { receiveProjectAttachment } from './project-attachment'

const uuid = z.string().uuid()
const receipt = z.object({ through: uuid }).strict()
const missing = { code: 'PROJECT_OR_RESOURCE_UNAVAILABLE' }
const invalid = { code: 'INVALID_REQUEST' }
const body = (c: Context) => c.req.json().catch(() => null)
export function createProjectServicesHandler(db: Database) {
  const app = new Hono()
  let ready = false
  app.onError((error, c) => {
    if (error instanceof WorkspaceStorageError) return c.json({ code: 'STORAGE_UNAVAILABLE' }, 503)
    if (error instanceof ProjectError || error instanceof MessageFileError)
      return c.json({ code: error.code }, error.status)
    if (error instanceof z.ZodError) return c.json(invalid, 400)
    throw error
  })
  const limit = bodyLimit({ maxSize: 32768 })
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store')
    if (!c.get('platformAccount')) return c.json({ code: 'AUTHENTICATION_REQUIRED' }, 401)
    const upload = c.req.method === 'POST' && c.req.path.endsWith('/messages/attachments')
    if (
      !['GET', 'HEAD', 'DELETE'].includes(c.req.method) &&
      !upload &&
      !(c.req.method === 'PUT' && /\/(reactions\/[^/]+|pin)\/?$/.test(c.req.path)) &&
      c.req.header('content-type')?.split(';')[0]?.trim() !== 'application/json'
    )
      return c.json(invalid, 415)
    if (!ready) ready = await projectServicesReady(db)
    if (!ready) return c.json({ code: 'PROJECT_SERVICES_UNAVAILABLE' }, 503)
    return upload ? next() : limit(c, next)
  })
  const writeLimit = createRateLimitMiddleware({
    namespace: 'project-message',
    windowMs: 60000,
    limit: 120,
    keyGenerator: (c) => c.get('platformAccount')!.userId,
  })
  app.get('/', async (c) => {
    const input = directoryInput.parse(c.req.query())
    return c.json(await listProjectServices(db, c.get('platformAccount')!.userId, input))
  })
  app.put('/:key/computer', async (c) => {
    const session = c.get('platformAccount')!,
      key = projectKey.parse(c.req.param('key'))
    const input = machineInput.parse(await body(c))
    const result = await withProject(db, session, key, (tx) =>
      associateComputer(tx, key, session.userId, input.computerId),
    )
    return result ? c.json(result) : c.json(missing, 404)
  })
  // Read and validate bodies before taking the transaction's row locks. Emit
  // only committed changes. Listeners refetch under their own live authority.
  async function run<T extends object>(c: Context, action: (p: ProjectChannels) => Promise<T>) {
    const session = c.get('platformAccount')!
    const key = projectKey.parse(c.req.param('key'))
    const result = await withProject(db, session, key, (tx, role) =>
      action(new ProjectChannels(tx, key, session.userId, role)),
    )
    return result ? c.json(result) : c.json(missing, 404)
  }
  app.get('/:key/members', (c) => {
    const query = memberQuery.parse(c.req.query())
    return run(c, (p) => p.members(query))
  })
  const channels = '/:key/channels'
  const channel = channels + '/:channelId'
  const messages = channel + '/messages'
  const message = messages + '/:messageId'
  app.get('/:key/capabilities', (c) =>
    run(c, async (p) => ({
      polls: true,
      preferences: true,
      typing: true,
      voice: projectVoiceAvailable(),
      manage: p.role !== 'viewer',
      bot: await new ProjectIM(p).botEnabled(),
      transcription: !!serverTranscriptConfig(),
    })),
  )
  app.put(channels + '/read-all', writeLimit, (c) => run(c, (p) => new ProjectIM(p).readAll()))
  app.get('/:key/preferences', (c) => run(c, (p) => new ProjectIM(p).preferences()))
  app.put(channel + '/mute', writeLimit, async (c) => {
    const enabled = z
      .object({ enabled: z.boolean() })
      .strict()
      .parse(await body(c)).enabled
    return run(c, (p) =>
      new ProjectIM(p).preference(channelKey.parse(c.req.param('channelId')), enabled),
    )
  })
  app.put(message + '/bookmark', writeLimit, async (c) => {
    const enabled = z
      .object({ enabled: z.boolean() })
      .strict()
      .parse(await body(c)).enabled
    return run(c, (p) =>
      new ProjectIM(p).preference(
        channelKey.parse(c.req.param('channelId')),
        enabled,
        uuid.parse(c.req.param('messageId')),
      ),
    )
  })
  app.get(message + '/reactions/:emoji', (c) =>
    run(c, (p) =>
      new ProjectIM(p).reactors(
        channelKey.parse(c.req.param('channelId')),
        uuid.parse(c.req.param('messageId')),
        reactionInput.parse(c.req.param('emoji')),
      ),
    ),
  )
  app.post(channel + '/polls', writeLimit, async (c) => {
    const input = pollInput.parse(await body(c))
    return run(c, (p) =>
      new ProjectIM(p).createPoll(channelKey.parse(c.req.param('channelId')), input),
    )
  })
  app.get(message + '/poll', (c) =>
    run(c, (p) =>
      new ProjectIM(p).poll(
        channelKey.parse(c.req.param('channelId')),
        uuid.parse(c.req.param('messageId')),
      ),
    ),
  )
  app.put(message + '/poll', writeLimit, async (c) => {
    const change = z
      .union([
        z.object({ choices: z.array(z.number().int().min(1).max(10)).max(10) }).strict(),
        z.object({ close: z.literal(true) }).strict(),
      ])
      .parse(await body(c))
    return run(c, (p) =>
      new ProjectIM(p).poll(
        channelKey.parse(c.req.param('channelId')),
        uuid.parse(c.req.param('messageId')),
        change,
      ),
    )
  })
  app.post(message + '/attachments/:attachmentId/transcript', writeLimit, async (c) => {
    const session = c.get('platformAccount')!
    const key = projectKey.parse(c.req.param('key')),
      ch = channelKey.parse(c.req.param('channelId')),
      id = uuid.parse(c.req.param('messageId')),
      attachment = uuid.parse(c.req.param('attachmentId'))
    const config = serverTranscriptConfig()
    if (!config) throw new ProjectError(503, 'TRANSCRIPTION_UNAVAILABLE')
    const source = await withProject(db, session, key, async (tx, role) => {
      const p = new ProjectChannels(tx, key, session.userId, role)
      const { room } = await new ProjectIM(p).message(ch, id)
      const [cached] = await tx.execute<{ text: string }>(
        sql`SELECT text FROM voice_transcripts WHERE attachment_id=${attachment}::uuid AND message_id=${id}::uuid AND status='ready' AND source='server' AND text IS NOT NULL`,
      )
      if (cached) return { cached: cached.text }
      const [file] = await tx.execute<{ filename: string; contentType: string }>(
        sql`SELECT filename,content_type AS "contentType" FROM attachments WHERE id=${attachment}::uuid AND message_id=${id}::uuid AND content_type LIKE 'audio/%' AND size<=${config.maxBytes}`,
      )
      if (!file) return
      return { file, response: await downloadAttachment(tx, room, id, attachment) }
    })
    if (!source) return c.json(missing, 404)
    if ('cached' in source) return c.json({ text: source.cached })
    const audio = Buffer.from(await source.response.arrayBuffer())
    if (audio.length > config.maxBytes) throw new ProjectError(413, 'VOICE_TOO_LARGE')
    const text = await transcribeWithProvider(new SafeHttpClient({ logger }), {
      config,
      audio,
      attachment: { id: attachment, ...source.file },
    }).catch(() => {
      throw new ProjectError(503, 'TRANSCRIPTION_FAILED')
    })
    return run(c, async (p) => {
      await new ProjectIM(p).message(ch, id, true)
      await p.tx.execute(
        sql`INSERT INTO voice_transcripts(attachment_id,message_id,status,text,source,provider,created_by_user_id) VALUES(${attachment}::uuid,${id}::uuid,'ready',${text},'server',${config.provider},${p.user}::uuid) ON CONFLICT(attachment_id) DO NOTHING`,
      )
      return { text }
    })
  })
  app.get(message + '/interactive-state', (c) =>
    run(c, (p) =>
      new ProjectIM(p).action(
        channelKey.parse(c.req.param('channelId')),
        uuid.parse(c.req.param('messageId')),
      ),
    ),
  )
  app.post(message + '/interactive-state', writeLimit, async (c) => {
    const { action, revision } = z
      .object({ action: z.number().int().min(0).max(5), revision: z.number().int().positive() })
      .strict()
      .parse(await body(c))
    return run(c, (p) =>
      new ProjectIM(p).action(
        channelKey.parse(c.req.param('channelId')),
        uuid.parse(c.req.param('messageId')),
        { action, revision },
      ),
    )
  })
  const agentState = (c: Context) =>
    run(c, (p) =>
      new ProjectIM(p).agent(
        channelKey.parse(c.req.param('channelId')),
        uuid.parse(c.req.param('messageId')),
        c.req.method === 'POST',
      ),
    )
  app.get(message + '/agent', agentState)
  app.post(message + '/agent', writeLimit, agentState)
  app.post(channel + '/voice', writeLimit, (c) =>
    run(c, async (p) => {
      if (!projectVoiceAvailable()) throw new ProjectError(503, 'RTC_UNAVAILABLE')
      const room = await p.room(channelKey.parse(c.req.param('channelId')), 'create')
      if (!room) throw new ProjectError(404, 'CHANNEL_UNAVAILABLE')
      const people = await p.tx.execute<{ id: string; name: string }>(
        sql`SELECT a.actor_id AS id,p.payload->>'name' AS name FROM studio_service_access_v1 a JOIN platform_creators p ON p.id=a.actor_id WHERE a.project_key=${p.key} ORDER BY a.actor_id LIMIT 500`,
      )
      return {
        ...issueProjectVoice(room, p.user),
        members: people.map((person) => ({ ...person, ...projectVoiceIds(room, person.id) })),
      }
    }),
  )
  app.get(channels, (c) => run(c, (p) => p.list()))
  app.post(channels, writeLimit, async (c) => {
    const input = channelInput.parse(await body(c))
    return run(c, (p) => p.create(input))
  })
  app.patch(channel, writeLimit, async (c) => {
    const id = channelKey.parse(c.req.param('channelId'))
    const patch = channelPatch.parse(await body(c))
    return run(c, (p) => p.manage(id, patch))
  })
  app.delete(channel, writeLimit, (c) => {
    const id = channelKey.parse(c.req.param('channelId'))
    return run(c, (p) => p.manage(id, null))
  })
  function conversation<T extends object>(
    c: Context,
    action: (room: ProjectMessages) => Promise<T>,
  ) {
    const channel = channelKey.parse(c.req.param('channelId'))
    return run(c, (p) => action(new ProjectMessages(p, channel)))
  }
  app.get(messages, (c) => {
    if (Object.values(c.req.queries()).some((values) => values.length !== 1))
      return c.json(invalid, 400)
    const query = historyInput.parse(c.req.query())
    return conversation(c, (m) => m.history(query))
  })
  app.post(messages, writeLimit, async (c) => {
    const input = channelMessageInput.parse(await body(c))
    return conversation(c, (m) => m.send(input))
  })
  app.post(messages + '/attachments', writeLimit, async (c) => {
    const session = c.get('platformAccount')!
    const key = projectKey.parse(c.req.param('key')),
      channel = channelKey.parse(c.req.param('channelId'))
    // Check before accepting bytes; the normal send path checks again after
    // spooling and before writing anything to the user's storage.
    const access = await withProject(db, session, key, async (tx, role) => {
      await new ProjectChannels(tx, key, session.userId, role).room(channel)
      return true
    })
    if (!access) return c.json(missing, 404)
    return receiveProjectAttachment(c.req.raw, (input, upload) =>
      conversation(c, (m) => m.send(input, upload)),
    )
  })
  app.get(message + '/attachments/:attachmentId', async (c) => {
    const session = c.get('platformAccount')!
    const key = projectKey.parse(c.req.param('key')),
      channel = channelKey.parse(c.req.param('channelId'))
    const id = uuid.parse(c.req.param('messageId')),
      attachment = uuid.parse(c.req.param('attachmentId'))
    const result = await withProject(db, session, key, async (tx, role) => {
      const room = await new ProjectChannels(tx, key, session.userId, role).room(channel)
      return room
        ? downloadAttachment(tx, room, id, attachment, c.req.method === 'HEAD')
        : undefined
    })
    return result ?? c.json(missing, 404)
  })
  app.patch(message, writeLimit, async (c) => {
    const id = uuid.parse(c.req.param('messageId'))
    const patch = editMessageInput.parse(await body(c))
    return conversation(c, (m) => m.update(id, patch))
  })
  app.delete(message, writeLimit, (c) => {
    const id = uuid.parse(c.req.param('messageId'))
    return conversation(c, (m) => m.update(id, null))
  })
  app.on(['PUT', 'DELETE'], message + '/pin', writeLimit, (c) => {
    const id = uuid.parse(c.req.param('messageId'))
    return conversation(c, (m) => m.pin(id, c.req.method === 'PUT'))
  })
  app.on(['PUT', 'DELETE'], message + '/reactions/:emoji', writeLimit, (c) => {
    const id = uuid.parse(c.req.param('messageId'))
    const emoji = reactionInput.parse(c.req.param('emoji'))
    return conversation(c, (m) => m.react(id, emoji, c.req.method === 'PUT'))
  })
  const read = async (c: Context) => {
    const input = receipt.parse(await body(c))
    return conversation(c, (m) => m.read(input.through))
  }
  app.put(channel + '/read', read)

  return app
}
