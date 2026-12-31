import { randomUUID } from 'node:crypto'
import { compare } from 'bcryptjs'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { describe, expect, it } from 'vitest'
import { seedAdminAccount } from '../src/bootstrap/administrator'
import * as schema from '../src/db/schema'

describe.runIf(process.env.DATABASE_URL)('Operator initialization', () => {
  it('serializes two initializers and never changes a password, user or role on restart', async () => {
    const namespace = 'initial_' + randomUUID().replaceAll('-', '')
    const root = postgres(process.env.DATABASE_URL!, { max: 1 })
    const client = postgres(process.env.DATABASE_URL!, { connection: { search_path: namespace } })
    const db = drizzle(client, { schema })
    const config = { ADMIN_EMAIL: 'first@example.invalid', ADMIN_PASSWORD: randomUUID() }
    try {
      await root`create schema ${root(namespace)}`
      await root`create table ${root(namespace)}.users (like users including all)`
      expect(await seedAdminAccount(db, {})).toBe('disabled')
      const results = await Promise.all([
        seedAdminAccount(db, config),
        seedAdminAccount(db, { ...config, ADMIN_EMAIL: 'other@example.invalid' }),
      ])
      expect(results.sort()).toEqual(['created', 'populated'])
      const all = () => db.select().from(schema.users)
      const rows = await all()
      expect(rows).toHaveLength(1)
      const user = rows[0]!
      expect(user.isAdmin).toBe(true)
      expect(await compare(config.ADMIN_PASSWORD, user.passwordHash)).toBe(true)
      const restart = { ADMIN_EMAIL: user.email.toUpperCase(), ADMIN_PASSWORD: randomUUID() }
      expect(await seedAdminAccount(db, restart)).toBe('populated')
      expect(await all()).toEqual(rows)
      await db.update(schema.users).set({ isAdmin: false })
      expect(await seedAdminAccount(db, { ...restart, ADMIN_EMAIL: user.email })).toBe('populated')
      expect(
        await seedAdminAccount(db, { ...restart, ADMIN_EMAIL: 'replacement@example.invalid' }),
      ).toBe('populated')
      expect(await all()).toEqual([{ ...user, isAdmin: false }])
    } finally {
      await client.end()
      try {
        await root`drop schema if exists ${root(namespace)} cascade`
      } finally {
        await root.end()
      }
    }
  })
})
