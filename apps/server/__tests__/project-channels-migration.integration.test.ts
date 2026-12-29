import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { accountFixture } from './fixtures/account-site'
import { installProjectChannels } from './fixtures/project-channels'

it('upgrades an occupied single-channel schema without synthesizing unread history', async () => {
  const site = await accountFixture('https://hub.localhost')
  const db = site.client
  try {
    // Model the fields consumed by 0146. This fixture must exercise the actual
    // upgrade even when the developer test DB already contains 0146 or later.
    await db.unsafe(`
      CREATE TABLE channels(id uuid PRIMARY KEY,project_key text UNIQUE,name varchar(100),is_archived boolean NOT NULL DEFAULT false);
      CREATE TABLE messages(id uuid PRIMARY KEY,channel_id uuid,created_at timestamptz,project_request_id uuid);
    `)
    const project = randomUUID(),
      other = randomUUID(),
      first = randomUUID(),
      second = randomUUID()
    await db`INSERT INTO channels(id,project_key,name) VALUES (${project},'project-A','Ninoid'),(${other},null,'Team')`
    await db`INSERT INTO messages VALUES (${second},${project},'2025-05-01',gen_random_uuid()),
      (${first},${project},'2025-01-04',gen_random_uuid()),(gen_random_uuid(),${other},now(),null)`
    await installProjectChannels(db)
    await installProjectChannels(db)
    expect(await db`SELECT name,project_channel_key FROM channels WHERE id=${project}`).toEqual([
      { name: 'general', project_channel_key: 'general' },
    ])
    expect(await db`SELECT name,project_channel_key FROM channels WHERE id=${other}`).toEqual([
      { name: 'Team', project_channel_key: null },
    ])
    expect(
      await db`SELECT id,project_position::int AS n FROM messages WHERE channel_id=${project} ORDER BY n`,
    ).toEqual([
      { id: first, n: 1 },
      { id: second, n: 2 },
    ])
    expect(await db`SELECT project_position FROM messages WHERE channel_id=${other}`).toEqual([
      { project_position: null },
    ])
    expect(await db`SELECT * FROM project_channel_reads`).toHaveLength(0)
    const room = randomUUID()
    await db`INSERT INTO channels(id,project_key,project_channel_key,name) VALUES (${room},'project-A',${room},'Posts')`
    await expect(
      db`INSERT INTO channels(id,project_key,project_channel_key,name) VALUES (gen_random_uuid(),'project-A','general','Duplicate')`,
    ).rejects.toMatchObject({ code: '23505' })
    await expect(
      db`UPDATE channels SET project_channel_key='general' WHERE id=${other}`,
    ).rejects.toMatchObject({ code: '23514' })
  } finally {
    await site.close()
  }
})
