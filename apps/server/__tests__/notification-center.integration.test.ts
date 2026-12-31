import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { Server } from 'socket.io'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { communityNotificationView, projectServicesView } from './fixtures/project-access'
import { identifySocketAccount } from '../src/modules/identity/realtime/account-session'
import { setupNotificationCenter } from '../src/modules/notifications/realtime/notification-center'
import { accountFixture } from './fixtures/account-site'

type Member = { id: string; cookie: string }
type Page = {
  items: Array<{
    id: string
    title: string
    kind: string
    read: boolean
    target: Record<string, string>
  }>
  unreadCount: number
  nextCursor: string | null
  watermark: string | null
}
const root = '/api/v1/notification-center'
const channel = randomUUID()
let site: Awaited<ReturnType<typeof accountFixture>>,
  recipient: Member,
  actor: Member,
  outsider: Member
let origin: string, io: Server, stop: (() => Promise<void>) | undefined
const request = (user: Member, path = '', body?: object, headers: Record<string, string> = {}) =>
  site.app.request(origin + root + path, {
    headers: { origin, cookie: user.cookie, 'content-type': 'application/json', ...headers },
    method: body ? 'PUT' : 'GET',
    body: body ? JSON.stringify(body) : undefined,
  })
async function register(name: string) {
  const res = await site.app.request(origin + '/api/auth/sign-up/email', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ name, email: randomUUID() + '@example.test', password: randomUUID() }),
  })
  expect(res.status).toBe(200)
  return {
    id: ((await res.json()) as { user: { id: string } }).user.id,
    cookie: res.headers.get('set-cookie')!.split(';')[0]!,
  }
}
async function list(path = '', user = recipient) {
  const res = await request(user, path)
  expect(res.status).toBe(200)
  expect(res.headers.get('cache-control')).toBe('private, no-store')
  return res.json() as Promise<Page>
}
async function message(author: Member, mention: Member, reply: string | null = null) {
  const id = randomUUID()
  await site.client`insert into messages(id,channel_id,author_id,content,project_request_id,project_position,project_mentions,reply_to_id)
    select ${id},${channel},${author.id},${'a'.repeat(200)},${randomUUID()},coalesce(max(project_position),0)+1,
      array[${mention.id}::uuid],${reply} from messages where channel_id=${channel}`
  return id
}
async function deliver(id: string, kind = 'project.mention', member = recipient) {
  const [row] =
    await site.client`select deliver_project_notification_v1(${member.id},${actor.id},${kind},${id}) as id`
  return row!.id as string | null
}
async function community(kind: string, id: string, member = recipient) {
  const [row] =
    await site.client`select deliver_community_notification_v1(${member.id},${actor.id},${kind},${id}) as id`
  return row!.id as string | null
}
async function note() {
  const id = 'note-' + randomUUID()
  await site.client`insert into community_notes(id,title,author_id) values (${id},'Private idea',${recipient.id})`
  await site.client`insert into community_likes values(${id},${actor.id})`
  return id
}

describe.skipIf(!process.env.DATABASE_URL)('one private notification center', () => {
  beforeAll(async () => {
    const server = createServer()
    io = new Server(server, { serveClient: false })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('No listener')
    origin = 'http://127.0.0.1:' + address.port
    site = await accountFixture(origin, ['channels', 'messages'])
    const db = site.client
    await db.unsafe(`
      create table platform_spaces(id text primary key,owner_id text,payload jsonb);
      create table platform_memberships(space_id text,user_id text,role text);
      create table studio_projects(id text primary key,name text,owner_id text,space_id text,status text,updated_at bigint);
      create table community_notes(id text primary key,title text,author_id text,space_id text,
        visibility text default 'private', status text default 'published', deleted_at double precision);
      create table community_comments(id text primary key,note_id text,author_id text,parent_id text,deleted boolean default false);
      create table community_follows(follower_id text,creator_id text);
      create table community_likes(note_id text,user_id text);
      create table community_ratings(note_id text,user_id text);
    `)
    await db.unsafe(projectServicesView + communityNotificationView)
    recipient = await register('Alice')
    actor = await register('Bob')
    outsider = await register('Eve')
    await db`insert into platform_spaces values ('team',${actor.id},'{"visibility":"private"}')`
    await db`insert into studio_projects values ('film','Secret film',${actor.id},'team','active',1)`
    await db`insert into channels(id,name,kind,is_private,project_key,project_channel_key)
      values(${channel},'Camera','project',true,'film',${channel})`
    io.use(async (socket, next) => {
      try {
        const account = await identifySocketAccount(socket, site.db, site.site)
        socket.data.userId = account.userId
        socket.data.sessionId = account.sessionId
        next()
      } catch {
        next(Error('Rejected'))
      }
    })
    stop = await setupNotificationCenter(io, site.db)
  }, 60000)
  beforeEach(async () => {
    await site.client.unsafe(`
      delete from notification_entries;
      delete from platform_memberships;
      delete from community_follows;
      update channels set is_archived=false;
      update platform_spaces set payload='{"visibility":"private"}';
      update studio_projects set status='active';
      update users set is_bot=false;
    `)
    await site.client`update platform_spaces set owner_id=${actor.id}`
    await site.client`insert into platform_memberships values ('team',${recipient.id},'viewer')`
  })
  afterAll(async () => {
    await stop?.()
    await io?.close()
    await site?.close()
  })

  it('rejects other credentials and strictly validates cursors, filters and read bodies', async () => {
    expect((await request({ ...recipient, cookie: '' })).status).toBe(401)
    expect(
      (await request(recipient, '', undefined, { authorization: 'Bearer invalid' })).status,
    ).toBe(401)
    expect(
      (await request(recipient, '', undefined, { origin: 'https://wrong.example.test' })).status,
    ).toBe(403)
    for (const path of [
      '?limit=51',
      '?limit=0&cursor=foo',
      '?limit=1&limit=2',
      '?actor=other',
      '?unreadOnly=yes',
      '?cursor=bad',
    ])
      expect((await request(recipient, path)).status).toBe(400)
    expect((await request(recipient, '/read-all', {})).status).toBe(400)
    expect((await request(recipient, '/read-all', { through: 'a'.repeat(1024) })).status).toBe(413)
    expect(
      (await request(recipient, '/read-all', {}, { 'content-type': 'text/plain' })).status,
    ).toBe(415)
    expect(
      (await request(recipient, '/' + randomUUID() + '/read', { action: 'approve' })).status,
    ).toBe(400)
    expect(await list()).toEqual({ items: [], nextCursor: null, watermark: null, unreadCount: 0 })
  })

  it('orders new deliveries by a recipient position and never acknowledges a later commit', async () => {
    const target = await message(actor, recipient)
    const project = await deliver(target)
    expect(project).toBeTruthy()
    expect(await deliver(target)).toBeNull()
    const liked = await note()
    const social = await community('note.liked', liked)
    expect(await community('note.liked', liked)).toBeNull()
    expect(await list('?limit=0')).toEqual({
      items: [],
      nextCursor: null,
      watermark: null,
      unreadCount: 2,
    })
    const first = await list('?limit=1')
    expect(first.items).toMatchObject([
      {
        id: social,
        source: 'community',
        kind: 'note.liked',
        read: false,
        title: 'Private idea',
        target: { type: 'note', noteId: liked },
      },
    ])
    const cursor = '?cursor=' + first.nextCursor
    const rest = await list(cursor)
    expect(rest.items).toMatchObject([
      {
        id: project,
        source: 'project',
        kind: 'project.mention',
        title: 'Secret film',
        preview: 'a'.repeat(140),
        target: { type: 'project', channelId: channel, projectId: 'film', messageId: target },
      },
    ])
    expect(rest.nextCursor).toBeNull()
    expect(rest.watermark).toBeNull()
    expect((await request(outsider, cursor)).status).toBe(400)
    expect((await request(recipient, cursor + '&unreadOnly=true')).status).toBe(400)
    expect((await request(outsider, '/' + social + '/read', {})).status).toBe(404)
    expect((await request(outsider, '/read-all', { through: first.watermark })).status).toBe(400)
    expect((await request(recipient, '/read-all', { through: first.nextCursor })).status).toBe(400)
    expect(await (await request(recipient, '/' + social + '/read', {})).json()).toEqual({
      updated: 1,
      unreadCount: 1,
    })
    expect(await (await request(recipient, '/' + social + '/read', {})).json()).toEqual({
      updated: 0,
      unreadCount: 1,
    })
    // Simulate clock skew. A newly committed notification must survive the old watermark.
    const late = await deliver(await message(actor, recipient))
    await site.client`update notification_entries set created_at=now()-interval '1 day' where id=${late}`
    const bulk = async () =>
      (await request(recipient, '/read-all', { through: first.watermark })).json()
    expect(await bulk()).toEqual({ updated: 1, unreadCount: 1 })
    expect(await bulk()).toEqual({ updated: 0, unreadCount: 1 })
    expect((await list('?unreadOnly=true')).items).toMatchObject([{ id: late, read: false }])
    expect((await list()).items.map((x) => x.id)).toEqual([late, social, project])
    expect(await site.client`select * from project_channel_reads`).toHaveLength(0)
  })

  it('checks real mention and reply relationships and hides revoked, withdrawn or archived resources', async () => {
    const parent = await message(recipient, actor)
    const reply = await message(actor, recipient, parent)
    expect(await deliver(reply, 'project.mention')).toBeNull()
    expect(await deliver(reply, 'project.reply', outsider)).toBeNull()
    const sent = await deliver(reply, 'project.reply')
    expect((await list()).items).toMatchObject([{ id: sent, kind: 'project.reply' }])
    await site.client`update messages set project_deleted_at=now() where id=${parent}`
    expect((await list()).unreadCount).toBe(0)
    const mentioned = await message(actor, recipient)
    const active = await deliver(mentioned)
    const first = await list()
    expect(first.items).toMatchObject([{ id: active, kind: 'project.mention' }])
    await site.client`update channels set is_archived=true`
    expect((await list()).items).toHaveLength(0)
    expect(await deliver(await message(actor, recipient))).toBeNull()
    await site.client`update channels set is_archived=false`
    await site.client`update platform_spaces set owner_id=${outsider.id}`
    expect((await list()).items).toHaveLength(0)
    expect((await request(recipient, '/' + active + '/read', {})).status).toBe(404)
    await site.client`update platform_spaces set owner_id=${actor.id}`
    await site.client`delete from platform_memberships where user_id=${recipient.id}`
    expect(await list()).toEqual({ items: [], nextCursor: null, unreadCount: 0, watermark: null })
    expect((await request(recipient, '/' + active + '/read', {})).status).toBe(404)
    expect(
      await (await request(recipient, '/read-all', { through: first.watermark })).json(),
    ).toEqual({
      updated: 0,
      unreadCount: 0,
    })
    expect(await deliver(await message(actor, recipient))).toBeNull()
    expect(
      await site.client`select id from notification_entries where read_at is not null`,
    ).toHaveLength(0)
  })

  it('verifies community delivery evidence and current creator, note, space and comment visibility', async () => {
    const id = await note()
    expect(await community('note.rated', id)).toBeNull()
    expect(await community('note.liked', id, outsider)).toBeNull()
    expect(await community('creator.followed', actor.id)).toBeNull()
    const parent = 'comment-' + randomUUID(),
      reply = 'comment-' + randomUUID(),
      comment = 'comment-' + randomUUID()
    await site.client`insert into community_comments(id,note_id,author_id,parent_id) values
      (${parent},${id},${recipient.id},null),(${reply},${id},${actor.id},${parent}),(${comment},${id},${actor.id},null)`
    await site.client`insert into community_ratings values(${id},${actor.id})`
    await site.client`insert into community_follows values(${actor.id},${recipient.id})`
    expect(await community('note.commented', reply)).toBeNull()
    const like = await community('note.liked', id)
    await community('note.rated', id)
    await community('note.commented', comment)
    await community('comment.replied', reply)
    const follow = await community('creator.followed', actor.id)
    expect((await list()).items).toMatchObject([
      { id: follow, title: 'Bob', target: { type: 'creator' } },
      { kind: 'comment.replied', target: { type: 'note', noteId: id, commentId: reply } },
      { kind: 'note.commented', target: { noteId: id, commentId: comment } },
      { kind: 'note.rated', target: { noteId: id } },
      { id: like, kind: 'note.liked' },
    ])
    await site.client`update community_comments set deleted=true where id=${reply}`
    expect((await list('?limit=0')).unreadCount).toBe(4)
    await site.client`update community_notes set space_id='team' where id=${id}`
    await site.client`delete from platform_memberships where user_id=${recipient.id}`
    expect((await list()).items).toMatchObject([{ id: follow }])
    expect((await request(recipient, '/' + like + '/read', {})).status).toBe(404)
    await site.client`update community_notes set visibility='public' where id=${id}`
    await site.client`update platform_spaces set payload='{"visibility":"public"}'`
    expect((await list('?limit=0')).unreadCount).toBe(4)
    await site.client`update platform_spaces set payload='{"visibility":"public","status":"archived"}'`
    expect((await list('?limit=0')).unreadCount).toBe(1)
    await site.client`update users set is_bot=true where id=${actor.id}`
    expect((await list()).items).toHaveLength(0)
    expect(await deliver(await message(actor, recipient))).toBeNull()
    expect(await community('note.liked', await note())).toBeNull()
  })

  it('keeps the high water mark behind uncommitted delivery and applies concurrent receipts only once', async () => {
    const earlier = await deliver(await message(actor, recipient))
    const later = await message(actor, recipient)
    let through: string | null = null
    await site.client.begin(async (tx) => {
      const [delivery] =
        await tx`select deliver_project_notification_v1(${recipient.id},${actor.id},'project.mention',${later}) as id`
      expect(delivery?.id).toBeTruthy()
      const page = await list()
      expect(page.items).toMatchObject([{ id: earlier }])
      through = page.watermark
    })
    const read = async () =>
      (await (await request(recipient, '/read-all', { through })).json()) as { updated: number }
    const results = await Promise.all([read(), read()])
    expect(results.map((r) => r.updated).sort()).toEqual([0, 1])
    expect((await list('?unreadOnly=true')).items).toMatchObject([{ target: { messageId: later } }])
  })

  it('hides undone community actions and never acknowledges them with an earlier receipt', async () => {
    const id = await note()
    await site.client`insert into community_follows values(${actor.id},${recipient.id})`
    await site.client`insert into community_ratings values(${id},${actor.id})`
    const like = await community('note.liked', id)
    await community('note.rated', id)
    await community('creator.followed', actor.id)
    const page = await list()
    expect(page.unreadCount).toBe(3)
    await site.client`delete from community_likes where note_id=${id}`
    await site.client`delete from community_ratings where note_id=${id}`
    await site.client`delete from community_follows where creator_id=${recipient.id}`
    expect((await list()).items).toHaveLength(0)
    expect((await request(recipient, '/' + like + '/read', {})).status).toBe(404)
    expect(
      await (await request(recipient, '/read-all', { through: page.watermark })).json(),
    ).toEqual({
      updated: 0,
      unreadCount: 0,
    })
    await site.client`insert into community_likes values(${id},${actor.id})`
    expect(await community('note.liked', id)).toBeNull()
    expect((await list()).items).toMatchObject([{ id: like, read: false }])
  })

  it('rolls back a receipt if a session expires between the update and the final count', async () => {
    const id = await deliver(await message(actor, recipient))
    // Simulate the clock crossing the expiry boundary without depending on timers.
    await site.client.unsafe(`
      CREATE FUNCTION expire_during_read() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE account_browser_sessions b SET expires_at=clock_timestamp()
          FROM user_sessions s WHERE b.session_id=s.id AND s.user_id=NEW.recipient_id;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER expire_after_receipt AFTER UPDATE OF read_at ON notification_entries
        FOR EACH ROW EXECUTE FUNCTION expire_during_read();
    `)
    try {
      expect((await request(recipient, '/' + id + '/read', {})).status).toBe(401)
      expect((await list()).items).toMatchObject([{ id, read: false }])
    } finally {
      await site.client.unsafe('DROP FUNCTION expire_during_read() CASCADE')
    }
  })

  it('invalidates only live account sockets after commit and never sends an item, actor, count or token', async () => {
    const listen = async (user: Member) => {
      const socket = new WebSocket(
        origin.replace('http:', 'ws:') + '/socket.io/?EIO=4&transport=websocket',
        {
          origin,
          headers: { cookie: user.cookie },
        },
      )
      const events: string[] = []
      let connected = false
      socket.on('message', (raw) => {
        const data = raw.toString()
        if (data.startsWith('0')) socket.send('40')
        else if (data === '2') socket.send('3')
        else if (data.startsWith('40')) connected = true
        else if (data.startsWith('42')) events.push(data)
      })
      await vi.waitFor(() => expect(connected).toBe(true), { timeout: 5000 })
      return { socket, events }
    }
    const a = await listen(recipient),
      b = await listen(actor)
    const signal = '42["notification:changed"]'
    try {
      const id = await message(actor, recipient)
      await expect(
        site.client.begin(async (tx) => {
          await tx`select deliver_project_notification_v1(${recipient.id},${actor.id},'project.mention',${id})`
          throw Error('rollback')
        }),
      ).rejects.toThrow('rollback')
      expect((await list()).unreadCount).toBe(0)
      const created = await deliver(id)
      await vi.waitFor(() => expect(a.events).toEqual([signal]), { timeout: 5000 })
      await request(recipient, '/' + created + '/read', {})
      await vi.waitFor(() => expect(a.events).toEqual([signal, signal]), { timeout: 5000 })
      await site.client`select pg_notify(
        'notification_'||left(encode(sha256(convert_to(current_schema(),'UTF8')),'hex'),40),
        'project:'||encode(sha256(convert_to(${recipient.id},'UTF8')),'hex'))`
      await vi.waitFor(() => expect(a.events.at(-1)).toBe('42["project:changed"]'), {
        timeout: 5000,
      })
      await site.client.begin(async (tx) => {
        await tx`select signal_notification_recipient_v1(${recipient.id})`
        await tx`select signal_notification_recipient_v1(${recipient.id})`
        await tx`update users set is_bot=true where id=${actor.id}`
        await tx`select signal_notification_recipient_v1(${actor.id})`
        await tx`update users set is_bot=false where id=${actor.id}`
      })
      await vi.waitFor(() => expect(a.events.slice(3)).toEqual([signal]), { timeout: 5000 })
      const first = await message(actor, recipient)
      const second = await message(actor, recipient)
      await site.client.begin(async (tx) => {
        for (const item of [first, second])
          await tx`select deliver_project_notification_v1(${recipient.id},${actor.id},'project.mention',${item})`
      })
      await vi.waitFor(() => expect(a.events.slice(3)).toEqual([signal, signal]), { timeout: 5000 })
      await site.client`delete from notification_entries where recipient_id=${recipient.id}`
      await vi.waitFor(() => expect(a.events.slice(3)).toEqual([signal, signal, signal]), {
        timeout: 5000,
      })
      expect(b.events).toEqual([])
      for (const state of ['Revoked', 'Expired']) {
        const revoked = await register(state)
        const peer = await listen(revoked)
        try {
          if (state === 'Revoked')
            await site.client`update user_sessions set revoked_at=now() where user_id=${revoked.id}`
          else
            await site.client`update account_browser_sessions b set expires_at=clock_timestamp()
          from user_sessions s where s.id=b.session_id and s.user_id=${revoked.id}`
          await site.client`insert into community_follows values(${actor.id},${revoked.id})`
          await community('creator.followed', actor.id, revoked)
          await vi.waitFor(() => expect(peer.socket.readyState).toBe(WebSocket.CLOSED), {
            timeout: 5000,
          })
          expect(peer.events).toEqual([])
          expect((await request(revoked)).status).toBe(401)
        } finally {
          peer.socket.terminate()
        }
      }
    } finally {
      a.socket.terminate()
      b.socket.terminate()
    }
  }, 45000)
})
