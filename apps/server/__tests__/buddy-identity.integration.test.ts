import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { eq } from 'drizzle-orm'
import { describe, it, expect, vi } from 'vitest'
import { accountFixture } from './fixtures/account-site'
import { businessFixture } from './fixtures/business'
import { db } from '../src/db'
import { agents, users } from '../src/db/schema'

describe.runIf(process.env.DATABASE_URL)('One Bot, one message identity', () => {
  it('rolls back the Bot on an Agent insert failure and leaves a single profile on retry', async () => {
    const { container, account } = businessFixture()
    const owner = await account()
    const service = container.resolve('botService')
    const dao = container.resolve('agentDao')
    const bots = () =>
      db.select({ id: users.id }).from(users).where(eq(users.username, payload.username))
    const payload = {
      name: 'Provisioning',
      username: 'bot_' + randomUUID().slice(0, 10),
      kernelType: 'external',
      ownerId: owner.id,
      config: {},
    }
    try {
      const failure = vi.spyOn(dao, 'create').mockRejectedValueOnce(Error('insert interrupted'))
      try {
        await expect(service.create(payload)).rejects.toThrow('insert interrupted')
      } finally {
        failure.mockRestore()
      }
      expect(await bots()).toEqual([])
      const agent = await service.create(payload)
      expect((await bots()).map((row) => row.id)).toEqual([agent.userId])
      expect(agent.userId).toBe(agent.botUser.id)
      expect(agent.botUser.isBot).toBe(true)
      expect((await db.select().from(agents).where(eq(agents.ownerId, owner.id)))[0]!.status).toBe(
        'running',
      )
      await service.delete(agent.id, owner.id)
      expect(await bots()).toHaveLength(0)
    } finally {
      await db.delete(users).where(eq(users.username, payload.username))
      await db.delete(users).where(eq(users.id, owner.id))
    }
  })
  it('preserves historic authors, recovers explicit ordinary grants and leaves ambiguous links disabled', async () => {
    const test = await accountFixture('https://hub.localhost')
    const q = test.client
    const app = randomUUID(),
      owner = randomUUID(),
      stranger = randomUUID(),
      room = randomUUID(),
      space = randomUUID()
    try {
      await q.unsafe(`
    ALTER TABLE users ADD COLUMN oauth_app_id uuid, ADD COLUMN parent_user_id uuid;
    CREATE TABLE oauth_apps(id uuid PRIMARY KEY);
    CREATE TABLE agents(id uuid PRIMARY KEY,user_id uuid,owner_id uuid,oauth_app_id uuid,buddy_user_id uuid,config jsonb);
    CREATE INDEX agents_user_id_idx ON agents(user_id);
    CREATE TABLE members(user_id uuid,server_id uuid,role text,joined_at timestamptz DEFAULT now(),UNIQUE(server_id,user_id));
    CREATE TABLE channels(id uuid PRIMARY KEY,kind text,server_id uuid,is_private boolean,is_archived boolean,is_shop_support boolean,name text DEFAULT 'public', topic text);
    CREATE TABLE channel_members(channel_id uuid,user_id uuid,joined_at timestamptz DEFAULT now(),UNIQUE(channel_id,user_id));
    CREATE TABLE messages(author_id uuid,content text);
   `)
      await q`INSERT INTO oauth_apps VALUES(${app})`
      await q`INSERT INTO channels(id,kind,server_id,is_private,is_archived,is_shop_support) VALUES (${room},'server',${space},false,false,false),(gen_random_uuid(),'server',${space},true,false,false),(gen_random_uuid(),'server',${space},true,false,true),(gen_random_uuid(),'dm',${space},false,false,false),(gen_random_uuid(),'project',${space},false,false,false)`
      async function buddy(parent: string, config: object, role = 'member') {
        const old = randomUUID(),
          current = randomUUID(),
          id = randomUUID()
        for (const person of [old, current])
          await q`INSERT INTO users(id,username,email,password_hash,is_bot,oauth_app_id,parent_user_id) VALUES (${person},${person.slice(0, 20)},${person + '@bot.test'},'disabled',true,${person === old ? app : null},${person === old ? parent : null})`
        await q`INSERT INTO agents VALUES(${id},${current},${owner},${app},${old},${JSON.stringify(config)}::jsonb)`
        await q`INSERT INTO members(user_id,server_id,role) VALUES(${old},${space},${role})`
        await q`INSERT INTO channel_members(channel_id,user_id) SELECT id,${old} FROM channels`
        await q`INSERT INTO messages VALUES (${old},'historical')`
        return { old, current, id }
      }
      const valid = await buddy(owner, { allowedServerIds: [space] })
      const conflict = await buddy(stranger, { buddyMode: 'shareable' })
      const denied = await buddy(owner, { buddyMode: 'private' })
      const elevated = await buddy(owner, { buddyMode: 'shareable' }, 'admin')
      const ddl = await readFile(
        new URL('../src/db/migrations/0190_buddy_identity.sql', import.meta.url),
        'utf8',
      )
      await q.begin(async (tx) => {
        for (const piece of ddl.split('--> statement-breakpoint')) await tx.unsafe(piece)
      })
      expect(
        (await q`SELECT buddy_user_id FROM agents WHERE id=${valid.id}`)[0]!.buddy_user_id,
      ).toBe(valid.current)
      expect(await q`SELECT author_id FROM messages WHERE author_id=${valid.old}`).toHaveLength(1)
      expect(await q`SELECT server_id FROM members WHERE user_id=${valid.old}`).toHaveLength(0)
      expect(
        await q`SELECT channel_id FROM channel_members WHERE user_id=${valid.old}`,
      ).toHaveLength(2)
      expect(
        (await q`SELECT previous_grants FROM buddy_identity_history WHERE agent_id=${valid.id}`)[0]!
          .previous_grants[0].channels,
      ).toHaveLength(3)
      expect(
        await q`SELECT channel_id FROM channel_members WHERE user_id=${valid.current}`,
      ).toEqual([{ channel_id: room }])
      for (const candidate of [conflict, denied, elevated]) {
        expect(
          await q`SELECT user_id FROM members WHERE user_id=${candidate.current}`,
        ).toHaveLength(0)
        expect(
          await q`SELECT user_id FROM channel_members WHERE user_id=${candidate.current}`,
        ).toHaveLength(0)
      }
      expect(
        (await q`SELECT reconciled FROM buddy_identity_history WHERE agent_id=${conflict.id}`)[0]!
          .reconciled,
      ).toBe(false)
      expect(
        (await q`SELECT buddy_user_id FROM agents WHERE id=${conflict.id}`)[0]!.buddy_user_id,
      ).toBeNull()
      await expect(
        q`UPDATE agents SET buddy_user_id=${valid.old} WHERE id=${valid.id}`,
      ).rejects.toMatchObject({ code: '23514' })

      // Exercise the actual upgrade with a duplicated account and a disabled
      // delegation that would otherwise pass the owner and application checks.
      const migrate = await readFile(
        new URL('../src/db/migrations/0205_bot_identity.sql', import.meta.url),
        'utf8',
      )
      const upgrade = () =>
        q.begin(async (tx) => {
          for (const piece of migrate.split('--> statement-breakpoint')) await tx.unsafe(piece)
        })
      const duplicate = randomUUID()
      await q`INSERT INTO agents(id,user_id,owner_id) VALUES(${duplicate},${valid.current},${stranger})`
      await expect(upgrade()).rejects.toThrow('AMBIGUOUS_BOT_ACCOUNT')
      await q`DELETE FROM agents WHERE id=${duplicate}`
      await q`UPDATE agents SET buddy_user_id=null WHERE id=${denied.id}`
      await q`UPDATE users SET parent_user_id=${stranger} WHERE id=${elevated.current}`
      await upgrade()
      expect(
        await q`SELECT user_id,oauth_app_id FROM agents WHERE oauth_app_id IS NOT NULL`,
      ).toEqual([{ user_id: valid.current, oauth_app_id: app }])
      expect(
        await q`SELECT previous_parent_id, binding_app_id FROM bot_origin_exceptions WHERE user_id=${elevated.current}`,
      ).toEqual([{ previous_parent_id: stranger, binding_app_id: app }])
      expect(await q`SELECT author_id FROM messages WHERE author_id=${valid.old}`).toHaveLength(1)
      await expect(
        q`INSERT INTO agents(id,user_id,owner_id) VALUES(${duplicate},${valid.current},${stranger})`,
      ).rejects.toMatchObject({ code: '23505' })
      await q`DELETE FROM oauth_apps WHERE id=${app}`
      expect(await q`SELECT user_id,oauth_app_id FROM agents WHERE id=${valid.id}`).toEqual([
        { user_id: valid.current, oauth_app_id: null },
      ])
      expect(
        await q`SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema()
        AND ((table_name='agents' AND column_name='buddy_user_id') OR
        (table_name='users' AND column_name IN ('oauth_app_id','parent_user_id')))`,
      ).toEqual([])
    } finally {
      await test.close()
    }
  })
  it('upgrades legacy Bot references without activating unrecognized keys or granting duplicate rewards', async () => {
    const test = await accountFixture('https://hub.localhost')
    const q = test.client
    try {
      await q.unsafe(`
        CREATE TABLE agents(id int PRIMARY KEY,config jsonb);
        CREATE TABLE api_tokens(scope text);
        CREATE TABLE oauth_consents(scope text);
        CREATE TABLE oauth_authorization_codes(scope text);
        CREATE TABLE oauth_access_tokens(scope text);
        CREATE TABLE space_app_command_consents(subject_kind text);
        CREATE TABLE rental_contracts(listing_snapshot jsonb);
        CREATE TABLE user_task_claims(id int PRIMARY KEY,task_key text);
        CREATE TABLE user_reward_logs(reference_key int,reward_key text,metadata jsonb,amount int);
        CREATE TABLE shops(id int PRIMARY KEY,settings jsonb);
        CREATE TABLE servers(desktop_layout jsonb);
        INSERT INTO servers VALUES ('{"widgets":[{"kind":"chat-input","defaultAgentId":"id"},{"kind":"typewriter"},{"kind":"chat-input","defaultAgentId":null}]}');
        INSERT INTO agents VALUES (1,'{"buddyMode":"private","botMode":"shareable","buddyTag":"old","serverWhitelist":["s"],"other":1}'),
                                    (2,'{"buddyMode":"shareable","allowedServerIds":[],"serverWhitelist":["hidden"]}'),
                                    (3,'{"botMode":"shareable"}');
        INSERT INTO api_tokens VALUES('bots:manage user:read,buddies:create,buddies:manage'),('bots:create'),('x:buddies:create');
        INSERT INTO oauth_consents VALUES('buddies:create buddies:manage user:read'),('bots:create bots:manage');
        INSERT INTO oauth_authorization_codes SELECT * FROM oauth_consents;
        INSERT INTO oauth_access_tokens SELECT * FROM oauth_consents;
        INSERT INTO space_app_command_consents VALUES('buddy');
        INSERT INTO rental_contracts VALUES('{"agentId":"bot","agentUserId":"user","price":10}');
        INSERT INTO user_task_claims VALUES (81,'create_buddy');
        INSERT INTO user_reward_logs VALUES (81,'task:create_buddy','{"taskKey":"create_buddy"}',150);
        INSERT INTO shops VALUES (1,'{"supportBuddyUserId":"shop-bot","supportBotUserId":"unapproved","other":4}'),(2,'{"supportBotUserId":"unapproved"}');
      `)
      const migration = await readFile(
        new URL('../src/db/migrations/0207_bot_contract.sql', import.meta.url),
        'utf8',
      )
      await q.begin(async (tx) => {
        for (const statement of migration.split('--> statement-breakpoint'))
          await tx.unsafe(statement)
      })
      expect((await q`SELECT desktop_layout FROM servers`)[0]?.desktop_layout.widgets).toEqual([
        { kind: 'chat-input', defaultBotId: 'id' },
        { kind: 'typewriter' },
        { kind: 'chat-input', defaultBotId: null },
      ])
      expect((await q`SELECT config FROM agents ORDER BY id`).map((x) => x.config)).toEqual([
        { botMode: 'private', botTag: 'old', allowedServerIds: ['s'], other: 1 },
        { botMode: 'shareable', allowedServerIds: [] },
        { botMode: 'private', allowedServerIds: [] },
      ])
      expect((await q`SELECT scope FROM api_tokens`).map((row) => row.scope.trim()).sort()).toEqual(
        ['', 'user:read,bots:create,bots:manage', 'x:buddies:create'],
      )
      expect(
        await q`SELECT trim(scope) AS scope FROM oauth_consents UNION SELECT trim(scope) FROM oauth_authorization_codes UNION SELECT trim(scope) FROM oauth_access_tokens ORDER BY scope`,
      ).toEqual([{ scope: '' }, { scope: 'bots:create bots:manage user:read' }])
      expect(await q`SELECT * FROM space_app_command_consents`).toEqual([{ subject_kind: 'bot' }])
      expect(await q`SELECT * FROM rental_contracts`).toEqual([
        { listing_snapshot: { botId: 'bot', botUserId: 'user', price: 10 } },
      ])
      expect(
        await q`SELECT c.id,c.task_key,l.amount,l.metadata FROM user_task_claims c JOIN user_reward_logs l ON l.reference_key=c.id AND l.reward_key='task:'||c.task_key`,
      ).toEqual([
        { id: 81, task_key: 'create_bot', amount: 150, metadata: { taskKey: 'create_bot' } },
      ])
      expect(await q`SELECT settings FROM shops ORDER BY id`).toEqual([
        { settings: { supportBotUserId: 'shop-bot', other: 4 } },
        { settings: {} },
      ])
    } finally {
      await test.close()
    }
  })
})
