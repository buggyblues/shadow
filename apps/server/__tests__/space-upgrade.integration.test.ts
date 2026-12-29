import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { accountFixture } from './fixtures/account-site'

it.runIf(process.env.DATABASE_URL)(
  'upgrades duplicate memberships and quarantines ambiguous short-ID tickets without changing DMs',
  async () => {
    const site = await accountFixture('https://hub.localhost')
    const q = site.client
    const space = randomUUID(),
      owner = randomUUID(),
      stranger = randomUUID()
    const alice = '12345678-1111-4aaa-8aaa-111111111111',
      bob = '12345678-2222-4aaa-8aaa-222222222222'
    const single = randomUUID(),
      collision = randomUUID(),
      dm = randomUUID()
    try {
      await q.unsafe(`
      CREATE TYPE member_role AS ENUM ('owner','admin','member');
      CREATE TABLE servers(id uuid PRIMARY KEY,owner_id uuid NOT NULL);
      CREATE TABLE members(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),server_id uuid,user_id uuid,role member_role,nickname varchar(64),joined_at timestamptz DEFAULT now());
      CREATE TABLE channels(id uuid PRIMARY KEY,server_id uuid,kind text,name text,topic text,is_private boolean DEFAULT false,is_archived boolean DEFAULT false,archived_at timestamptz,created_at timestamptz DEFAULT now());
      CREATE TABLE messages(channel_id uuid,author_id uuid,content text);
      CREATE TABLE channel_members(channel_id uuid,user_id uuid);
      CREATE TABLE channel_join_requests(channel_id uuid,user_id uuid,status text,reviewed_by uuid,reviewed_at timestamptz);
    `)
      for (const id of [owner, alice, bob, stranger])
        await q`INSERT INTO users(id,username,email,password_hash) VALUES (${id},${id.slice(9, 22)},${id + '@example.test'},'disabled')`
      await q`INSERT INTO servers VALUES(${space},${owner})`
      await q`INSERT INTO members(server_id,user_id,role) VALUES
      (${space},${owner},'member'),(${space},${alice},'member'),(${space},${alice},'admin'),(${space},${bob},'owner')`
      await q`INSERT INTO channels(id,server_id,kind,name) VALUES
      (${single},${space},'server','shop-support-12345678'),
      (${collision},${space},'server','shop-support-12345678-2'),
      (${dm},null,'dm','shop-support-12345678')`
      await q`INSERT INTO messages VALUES (${single},${alice},'[商城客服] One'),
      (${collision},${alice},'[商城客服] Two'),(${collision},${bob},'[商城客服] Three')`
      await q`INSERT INTO channel_members VALUES (${dm},${stranger}),(${single},${stranger}),(${single},${alice}),
      (${single},${bob}),(${collision},${alice}),(${collision},${bob})`
      await q`INSERT INTO channel_join_requests (channel_id,user_id,status) VALUES(${single},${bob},'pending')`
      for (const name of ['0185_space_memberships', '0186_private_shop_support']) {
        const sql = await readFile(
          new URL('../src/db/migrations/' + name + '.sql', import.meta.url),
          'utf8',
        )
        await q.begin(async (tx) => {
          for (const statement of sql.split('--> statement-breakpoint')) await tx.unsafe(statement)
        })
      }
      expect(await q`SELECT user_id,role::text FROM members ORDER BY members.role,user_id`).toEqual(
        [
          { user_id: owner, role: 'owner' },
          { user_id: alice, role: 'member' },
          { user_id: bob, role: 'member' },
        ],
      )
      expect(await q`SELECT * FROM space_membership_history`).toHaveLength(3)
      expect(await q`SELECT * FROM channels WHERE id=${single}`).toMatchObject([
        { is_private: true, is_archived: false, support_user_id: alice },
      ])
      expect(await q`SELECT * FROM channels WHERE id=${collision}`).toMatchObject([
        { is_private: true, is_archived: true, support_user_id: null },
      ])
      expect(await q`SELECT * FROM channel_members WHERE channel_id<>${dm}`).toEqual([
        { channel_id: single, user_id: alice },
      ])
      expect(await q`SELECT * FROM channel_members WHERE channel_id=${dm}`).toHaveLength(1)
      expect(await q`SELECT * FROM channel_join_requests`).toMatchObject([{ status: 'rejected' }])
      expect(await q`SELECT * FROM messages`).toHaveLength(3)
    } finally {
      await site.close()
    }
  },
)
