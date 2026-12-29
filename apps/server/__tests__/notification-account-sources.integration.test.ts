import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createAppContainer } from '../src/bootstrap/services'
import { ChannelJoinRequestDao } from '../src/modules/messaging/data/channel-join-request.dao'
import { ServerJoinRequestDao } from '../src/modules/community/data/server-join-request.dao'
import { createChannelHandler } from '../src/modules/messaging/routes/channel.handler'
import { createServerHandler } from '../src/modules/community/routes/server.handler'
import { accountFixture } from './fixtures/account-site'

type Member = { id: string; cookie: string }
type Page = {
  unreadCount: number
  items: Array<{
    id: string
    source: string
    kind: string
    title: string
    preview: string | null
    read: boolean
    target: Record<string, string | null>
  }>
}
const origin = 'http://127.0.0.1:3735'
const center = origin + '/api/v1/notification-center'
const server = randomUUID(),
  channel = randomUUID(),
  publicChannel = randomUUID(),
  dm = randomUUID(),
  shop = randomUUID()
let site: Awaited<ReturnType<typeof accountFixture>>
let owner: Member, member: Member, visitor: Member
let servers: ServerJoinRequestDao, channels: ChannelJoinRequestDao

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
async function list(user: Member) {
  const res = await site.app.request(center, { headers: { origin, cookie: user.cookie } })
  expect(res.status).toBe(200)
  return res.json() as Promise<Page>
}
const read = (user: Member, id: string) =>
  site.app.request(center + '/' + id + '/read', {
    method: 'PUT',
    headers: { origin, cookie: user.cookie, 'content-type': 'application/json' },
    body: '{}',
  })
const mention = (user: Member) => ({
  kind: 'user',
  userId: user.id,
  targetId: user.id,
  token: '<@' + user.id + '>',
})

const oldTables = [
  'notifications',
  'notification_events',
  'notification_deliveries',
  'notification_preferences',
  'notification_channel_preferences',
  'user_push_tokens',
  'user_web_push_subscriptions',
  'space_app_notification_topics',
  'space_app_notification_preferences',
]
const oldTypes = [
  'notification_type',
  'notification_strategy',
  'notification_channel',
  'notification_delivery_status',
]

describe.skipIf(!process.env.DATABASE_URL)(
  'account events share the live, cookie-authenticated inbox',
  () => {
    beforeAll(async () => {
      site = await accountFixture(origin, [
        'servers',
        'members',
        'channels',
        'channel_members',
        'threads',
        'messages',
        'friendships',
        'server_join_requests',
        'channel_join_requests',
        'shops',
        'orders',
      ])
      const db = site.client
      const full = createAppContainer(site.db)
      site.app.route('/api/servers', createServerHandler(full))
      site.app.route('/api', createChannelHandler(full))
      servers = new ServerJoinRequestDao(site)
      channels = new ChannelJoinRequestDao(site)
      owner = await register('Owner')
      member = await register('Member')
      visitor = await register('Visitor')
      await db`INSERT INTO servers(id,name,owner_id,invite_code) VALUES(${server},'Team',${owner.id},'77777777')`
      await db`INSERT INTO channels(id,name,server_id,is_private)
      VALUES(${channel},'Private',${server},true),(${publicChannel},'General',${server},false)`
      await db`INSERT INTO channels(id,name,kind,dm_user_a_id,dm_user_b_id,dm_pair_key,is_private)
      VALUES(${dm},'DM','dm',${owner.id},${member.id},'pair',true)`
      await db`INSERT INTO shops(id,scope_kind,owner_user_id,name) VALUES(${shop},'user',${owner.id},'Shop')`
      await db`INSERT INTO orders(shop_id,buyer_id,order_no,status,total_amount,paid_at)
      VALUES(${shop},${member.id},'old','paid',111,now())`
      const sql = await readFile(
        new URL('../src/db/migrations/0148_notification_account_sources.sql', import.meta.url),
        'utf8',
      )
      await db.begin(async (tx) => {
        const [scope] =
          await tx`SELECT current_schema() AS ns,current_schemas(false)=array[current_schema()] AS isolated`
        if (
          !scope?.isolated ||
          scope.ns !== site.schema ||
          !site.schema.startsWith('account_test_')
        )
          throw Error('Private fixture required')
        // Reproduce the old FK/enum ownership boundary, including a legacy row.
        for (const name of oldTypes) await tx.unsafe('CREATE TYPE ' + name + " AS ENUM ('old')")
        await tx.unsafe(`
        CREATE TABLE notifications(id int PRIMARY KEY,kind notification_type);
        INSERT INTO notifications VALUES(1,'old');
        CREATE TABLE notification_events(id int PRIMARY KEY,notification_id int REFERENCES notifications);
        CREATE TABLE notification_deliveries(event_id int REFERENCES notification_events,channel notification_channel,status notification_delivery_status);
        CREATE TABLE notification_preferences(strategy notification_strategy);
      `)
        for (const name of oldTables.slice(4)) await tx.unsafe('CREATE TABLE ' + name + '(id int)')
        for (const statement of sql.split('--> statement-breakpoint')) await tx.unsafe(statement)
        expect(await tx`SELECT * FROM notification_entries`).toHaveLength(0)
      })
    }, 20000)
    afterAll(async () => {
      await site?.close()
    })
    beforeEach(async () => {
      const db = site.client
      await db`TRUNCATE notification_entries,server_join_requests,channel_join_requests,members,channel_members,messages,threads,friendships`
      await db`UPDATE channels SET is_archived=false`
      await db`INSERT INTO members(server_id,user_id,role) VALUES(${server},${owner.id},'owner'),(${server},${member.id},'member')`
      await db`INSERT INTO channel_members(channel_id,user_id) VALUES
      (${channel},${owner.id}),(${dm},${owner.id}),(${dm},${member.id})`
    })

    it('removes all delivery state and never imports a historical payment on shipping', async () => {
      const db = site.client
      for (const name of oldTables)
        expect((await db`SELECT to_regclass(${name}) AS value`)[0]!.value).toBeNull()
      for (const name of oldTypes)
        expect((await db`SELECT to_regtype(${name}) AS value`)[0]!.value).toBeNull()
      await db`UPDATE orders SET status='shipped',shipped_at=now() WHERE order_no='old'`
      expect((await list(member)).items.map((i) => i.kind)).toEqual(['order.shipped'])
    })

    it('keeps DM membership live, suppresses a blocked or unrelated actor, and honors rollbacks', async () => {
      const db = site.client
      await expect(
        db.begin(async (tx) => {
          await tx`INSERT INTO messages(channel_id,author_id,content) VALUES(${dm},${owner.id},'not committed')`
          throw Error('rollback')
        }),
      ).rejects.toThrow('rollback')
      await db`INSERT INTO messages(channel_id,author_id,content) VALUES(${dm},${visitor.id},'not a participant')`
      const id = randomUUID()
      await db`INSERT INTO messages(id,channel_id,author_id,content) VALUES(${id},${dm},${owner.id},${'x'.repeat(200)})`
      const page = await list(member)
      expect(page.unreadCount).toBe(1)
      expect(page.items).toMatchObject([
        {
          source: 'account',
          kind: 'dm.message',
          preview: 'x'.repeat(140),
          target: { type: 'message', serverId: null, channelId: dm, messageId: id, threadId: null },
        },
      ])
      expect((await read(visitor, page.items[0]!.id)).status).toBe(404)
      expect((await list(visitor)).items).toEqual([])
      await db`INSERT INTO friendships(requester_id,addressee_id,status) VALUES(${member.id},${owner.id},'blocked')`
      expect((await read(member, page.items[0]!.id)).status).toBe(404)
      expect((await list(member)).unreadCount).toBe(0)
      await db`DELETE FROM messages WHERE id=${id}`
      expect(await db`SELECT * FROM notification_entries`).toHaveLength(0)
    })

    it('uses a canonical mention or a same-channel parent, prefers replies and never bypasses private access', async () => {
      const db = site.client
      const root = randomUUID(),
        thread = randomUUID()
      const target = mention(member)
      await db`INSERT INTO messages(channel_id,author_id,content,metadata)
      VALUES(${channel},${owner.id},${target.token},${JSON.stringify({ mentions: [target] })})`
      await db`INSERT INTO channel_members(channel_id,user_id) VALUES(${channel},${member.id})`
      await db`INSERT INTO messages(id,channel_id,author_id,content) VALUES(${root},${channel},${member.id},'Question')`
      await db`INSERT INTO threads(id,name,creator_id,channel_id,parent_message_id) VALUES(${thread},'Thread',${member.id},${channel},${root})`
      await db`INSERT INTO messages(channel_id,author_id,content,metadata,reply_to_id,thread_id)
      VALUES(${channel},${owner.id},${target.token},${JSON.stringify({ mentions: [target, target] })},NULL,NULL),
            (${channel},${owner.id},${target.token},${JSON.stringify({ mentions: [target] })},${root},NULL),
            (${channel},${owner.id},'Thread reply',NULL,NULL,${thread}),
            (${channel},${owner.id},'No mention',${JSON.stringify({ mentions: [{ ...target, token: 'No' }] })},NULL,NULL),
            (${channel},${owner.id},'Malformed','{"mentions":{}}',NULL,NULL),
            (${publicChannel},${owner.id},'Cross-channel',NULL,${root},NULL)`
      const page = await list(member)
      expect(page.items.map((i) => i.kind)).toEqual([
        'message.reply',
        'message.reply',
        'message.mention',
      ])
      expect(page.items[0]?.target.threadId).toBe(thread)
      expect((await read(member, page.items[0]!.id)).status).toBe(200)
      expect(await db`SELECT * FROM project_channel_reads`).toHaveLength(0)
      expect((await list(member)).unreadCount).toBe(2)
      await db`DELETE FROM channel_members WHERE channel_id=${channel} AND user_id=${member.id}`
      expect((await list(member)).items).toEqual([])
      expect((await read(member, page.items[1]!.id)).status).toBe(404)
    })

    it('acknowledges a friendship without accepting and drops the action once answered', async () => {
      const db = site.client
      const id = randomUUID()
      await db`INSERT INTO friendships(id,requester_id,addressee_id) VALUES(${id},${visitor.id},${owner.id})`
      const page = await list(owner)
      expect(page.items).toMatchObject([
        { kind: 'friend.requested', target: { type: 'friendRequest', requestId: id } },
      ])
      expect((await read(owner, page.items[0]!.id)).status).toBe(200)
      expect(await db`SELECT status FROM friendships WHERE id=${id}`).toMatchObject([
        { status: 'pending' },
      ])
      await db`UPDATE friendships SET status='accepted' WHERE id=${id}`
      expect((await list(owner)).items).toEqual([])
    })

    it('signals only the affected inbox on commit without leaking content or delivering edits twice', async () => {
      const db = site.client
      const digest = (value: string) => createHash('sha256').update(value).digest('hex')
      const signals: string[] = []
      const subscription = await db.listen(
        'notification_' + digest(site.schema).slice(0, 40),
        (signal) => signals.push(signal),
      )
      const expectOneSignal = async () => {
        await expect.poll(() => signals.length).toBe(1)
        expect(signals.splice(0)).toEqual([digest(member.id)])
      }
      try {
        const id = randomUUID()
        const target = mention(member)
        await db`INSERT INTO channel_members(channel_id,user_id) VALUES(${channel},${member.id})`
        await db`INSERT INTO messages(id,channel_id,author_id,content,metadata)
        VALUES(${id},${channel},${owner.id},${target.token},${JSON.stringify({ mentions: [target] })})`
        await expectOneSignal()
        const initial = (await list(member)).items[0]!
        await db.begin(async (tx) => {
          await tx`UPDATE messages SET content=${target.token + ' private draft'} WHERE id=${id}`
          await tx`UPDATE messages SET content=${target.token + ' final draft'} WHERE id=${id}`
          expect(signals).toEqual([])
        })
        await expectOneSignal()
        expect((await list(member)).items).toMatchObject([
          { id: initial.id, preview: target.token + ' final draft' },
        ])
        await db`UPDATE channels SET is_archived=true WHERE id=${channel}`
        await expectOneSignal()
        expect((await list(member)).unreadCount).toBe(0)
        await db`UPDATE channels SET is_archived=false WHERE id=${channel}`
        await expectOneSignal()
        await db`DELETE FROM channel_members WHERE channel_id=${channel} AND user_id=${member.id}`
        await expectOneSignal()
        expect((await list(member)).items).toEqual([])
      } finally {
        await subscription.unlisten()
      }
    })

    it('removes all reviewer actions on decision and grants only public channels before commit', async () => {
      const db = site.client
      await db`UPDATE members SET role='admin' WHERE user_id=${member.id}`
      const request = await servers.request(server, visitor.id)
      expect((await list(owner)).items).toMatchObject([
        {
          kind: 'server.join_requested',
          target: {
            type: 'serverRequest',
            serverId: server,
            requestId: request.id,
            status: 'pending',
          },
        },
      ])
      expect((await list(member)).unreadCount).toBe(1)
      await db`UPDATE members SET role='member' WHERE user_id=${member.id}`
      expect((await list(member)).unreadCount).toBe(0)
      expect(await servers.review(request.id, 'approved', member.id)).toBeNull()
      const decisions = await Promise.all([
        servers.review(request.id, 'approved', owner.id),
        servers.review(request.id, 'approved', owner.id),
      ])
      expect(decisions.filter(Boolean)).toHaveLength(1)
      expect(await servers.review(request.id, 'rejected', owner.id)).toBeNull()
      expect((await list(owner)).items).toEqual([])
      expect((await list(visitor)).items).toMatchObject([
        { kind: 'server.join_approved', target: { status: 'approved' } },
      ])
      expect(
        await db`SELECT channel_id FROM channel_members WHERE user_id=${visitor.id}`,
      ).toMatchObject([{ channel_id: publicChannel }])
      await db`DELETE FROM members WHERE user_id=${visitor.id}`
      expect((await list(visitor)).items).toEqual([])
    })

    it('never lets a stale channel decision grant a later request and rolls back membership failures', async () => {
      const db = site.client
      const first = await channels.request(channel, member.id)
      expect((await list(owner)).items).toMatchObject([
        {
          kind: 'channel.join_requested',
          target: {
            type: 'channelRequest',
            channelId: channel,
            serverId: server,
            requestId: first.id,
            status: 'pending',
          },
        },
      ])
      await channels.review(first.id, 'rejected', owner.id)
      expect((await list(member)).items).toMatchObject([
        { kind: 'channel.join_rejected', target: { status: 'rejected' } },
      ])
      const second = await channels.request(channel, member.id)
      expect(second.id).not.toBe(first.id)
      expect(await channels.review(first.id, 'approved', owner.id)).toBeNull()
      expect((await list(member)).items).toEqual([])
      await db`ALTER TABLE channel_members ADD CONSTRAINT deny_join CHECK(false) NOT VALID`
      try {
        await expect(channels.review(second.id, 'approved', owner.id)).rejects.toThrow()
      } finally {
        await db`ALTER TABLE channel_members DROP CONSTRAINT deny_join`
      }
      expect((await list(owner)).items).toMatchObject([
        { kind: 'channel.join_requested', target: { requestId: second.id } },
      ])
      expect((await list(member)).unreadCount).toBe(0)
      const decisions = await Promise.all([
        channels.review(second.id, 'approved', owner.id),
        channels.review(second.id, 'approved', owner.id),
      ])
      expect(decisions.filter(Boolean)).toHaveLength(1)
      expect((await list(member)).items).toMatchObject([
        { kind: 'channel.join_approved', target: { status: 'approved' } },
      ])
      await db`UPDATE channels SET is_archived=true WHERE id=${channel}`
      expect((await list(member)).items).toEqual([])
    })

    it('opens existing server and channel approvals from the same authenticated first-party account', async () => {
      const decide = (path: string, caller: string = origin) =>
        site.app.request(origin + path, {
          method: 'PATCH',
          headers: { origin: caller, cookie: owner.cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ status: 'approved' }),
        })
      await servers.request(server, visitor.id)
      const [serverAction] = (await list(owner)).items
      const serverPath = '/api/servers/join-requests/' + serverAction!.target.requestId
      expect((await decide(serverPath, 'https://untrusted.example.test')).status).toBe(403)
      expect((await decide(serverPath)).status).toBe(200)
      await channels.request(channel, visitor.id)
      const [channelAction] = (await list(owner)).items
      const channelPath = '/api/channel-join-requests/' + channelAction!.target.requestId
      expect((await decide(channelPath, 'https://untrusted.example.test')).status).toBe(403)
      expect((await decide(channelPath)).status).toBe(200)
      expect((await list(visitor)).items.map((item) => item.kind)).toEqual([
        'channel.join_approved',
        'server.join_approved',
      ])
    })

    it('restricts order milestones to the buyer, exposing only the authorized shop and order pointer', async () => {
      const db = site.client
      const id = randomUUID()
      await db`INSERT INTO orders(id,shop_id,buyer_id,order_no,total_amount,shipping_address,tracking_no)
      VALUES(${id},${shop},${member.id},'secret-number',2345,'{"name":"secret-name"}','secret-tracking')`
      await db`UPDATE orders SET status='paid',paid_at=now() WHERE id=${id}`
      await db`UPDATE orders SET status='shipped',shipped_at=now() WHERE id=${id}`
      await db`UPDATE orders SET status='completed' WHERE id=${id}`
      const page = await list(member)
      expect(page.items.map((i) => i.kind)).toEqual(['order.shipped', 'order.paid'])
      for (const item of page.items) {
        expect(item.target).toEqual({ type: 'order', orderId: id })
        expect(item.title).toBe('Shop')
        expect(item.preview).toBeNull()
      }
      expect(JSON.stringify(page)).not.toContain('secret-')
      expect((await list(owner)).items).toEqual([])
      expect((await list(visitor)).items).toEqual([])
      await db`UPDATE orders SET status='refunded' WHERE id=${id}`
      expect((await list(member)).items).toEqual([])
    })
  },
)
