import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { accountFixture } from './fixtures/account-site'

it.runIf(process.env.DATABASE_URL)(
  'removes plaintext and unbound Bot hashes without copying them or changing runtime configuration',
  async () => {
    const site = await accountFixture('https://hub.localhost')
    const db = site.client
    const id = randomUUID(),
      second = randomUUID()
    try {
      await db`create table agents(id uuid primary key,config jsonb not null)`
      await db`insert into agents values(${id},'{"lastToken":"secret","lastTokenHash":"old","lastTokenIssuedAt":"then","credentialRevokedAt":"later","runtime":{"active":true}}'::jsonb),(${second},'{"name":"safe"}'::jsonb)`
      const migration = await readFile(
        new URL('../src/db/migrations/0200_agent_credentials.sql', import.meta.url),
        'utf8',
      )
      await db.begin(async (tx) => {
        for (const part of migration.split('--> statement-breakpoint')) await tx.unsafe(part)
      })
      expect(await db`select config from agents where id=${id}`).toEqual([
        { config: { runtime: { active: true } } },
      ])
      expect(await db`select config from agents where id=${second}`).toEqual([
        { config: { name: 'safe' } },
      ])
      expect(await db`select * from agent_credentials`).toHaveLength(0)
      await expect(
        db`update agents set config='{"lastToken":"secret"}'::jsonb`,
      ).rejects.toMatchObject({ code: '23514' })
    } finally {
      await site.close()
    }
  },
)
