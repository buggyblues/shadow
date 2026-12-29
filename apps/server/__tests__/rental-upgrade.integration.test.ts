import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import postgres from 'postgres'
import { it, expect } from 'vitest'

it.runIf(process.env.DATABASE_URL)(
  'archives obsolete price flags, pauses ambiguous offers and preserves signed costs on upgrade',
  async () => {
    const sql = postgres(process.env.DATABASE_URL!, { max: 1 })
    const name = 'rental_upgrade_' + randomUUID().replaceAll('-', '')
    const migration = await readFile(
      new URL('../src/db/migrations/0203_rental_catalog.sql', import.meta.url),
      'utf8',
    )
    try {
      await sql.begin(async (tx) => {
        await tx`create schema ${tx(name)}`
        await tx`set local search_path to ${tx(name)}`
        await tx`create table agent_listings(id uuid primary key default gen_random_uuid(),owner_id uuid not null default gen_random_uuid(),agent_id uuid default gen_random_uuid(),
     title text, hourly_rate int not null default 0,daily_rate int not null default 0,monthly_rate int not null default 0,
     premium_markup int not null default 0, is_listed boolean default true,pricing_version int not null default 1,
     listing_status text default 'active',updated_at timestamptz)`
        await tx`create table rental_contracts(id uuid primary key default gen_random_uuid(),pricing_version int default 1,hourly_rate int,deposit_amount int,total_cost int,listing_snapshot jsonb)`
        await tx`insert into agent_listings(title,hourly_rate,daily_rate,monthly_rate,premium_markup) values('hourly',7,50,1900,5)`
        await tx`insert into agent_listings(title,pricing_version,is_listed) values('hidden',2,false),('daily',2,true)`
        await tx`insert into agent_listings(title,pricing_version,agent_id) values ('detached',2,null)`
        await tx`insert into rental_contracts(hourly_rate,deposit_amount,total_cost,listing_snapshot) values(7,88,311,'{"title":"signed"}')`
        const before = await tx`select * from rental_contracts`
        for (const statement of migration.split('--> statement-breakpoint'))
          if (statement.trim()) await tx.unsafe(statement)
        expect(await tx`select * from rental_contracts`).toEqual(before)
        expect(await tx`select title from agent_listings where listing_status='active'`).toEqual([
          { title: 'daily' },
        ])
        expect(
          await tx`select title from agent_listings where listing_status='paused' order by title`,
        ).toEqual([{ title: 'detached' }, { title: 'hidden' }, { title: 'hourly' }])
        expect(
          await tx`select l.title,a.hourly_rate,a.daily_rate,a.monthly_rate,a.premium_markup,a.is_listed,a.listing_status from agent_listing_retired_prices a join agent_listings l on a.listing_id=l.id order by title`,
        ).toEqual([
          {
            title: 'hidden',
            hourly_rate: 0,
            daily_rate: 0,
            monthly_rate: 0,
            premium_markup: 0,
            is_listed: false,
            listing_status: 'active',
          },
          {
            title: 'hourly',
            hourly_rate: 7,
            daily_rate: 50,
            monthly_rate: 1900,
            premium_markup: 5,
            is_listed: true,
            listing_status: 'active',
          },
        ])
        const [fresh] = await tx`insert into agent_listings(title) values('current') returning *`
        expect(fresh?.pricing_version).toBe(2)
        expect(fresh).not.toHaveProperty('hourly_rate')
        expect(fresh).not.toHaveProperty('is_listed')
        await expect(
          tx.savepoint(async (save) => {
            await save`update agent_listings set listing_status='active' where title='hourly'`
          }),
        ).rejects.toMatchObject({ code: '23514' })
        await tx`drop schema ${tx(name)} cascade`
      })
    } finally {
      await sql.end()
    }
  },
)
