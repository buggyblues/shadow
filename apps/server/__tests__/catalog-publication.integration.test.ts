import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import postgres from 'postgres'
import { expect, it } from 'vitest'

it.runIf(process.env.DATABASE_URL)(
  'preserves conflicting offer IDs, requires republication and allows independent promotions',
  async () => {
    const sql = postgres(process.env.DATABASE_URL!, { max: 1 })
    const ddl = await readFile(
      new URL('../src/db/migrations/0204_catalog_publication.sql', import.meta.url),
      'utf8',
    )
    const scope = 'offer_' + randomUUID().replaceAll('-', '')
    const product = randomUUID()
    try {
      await sql.begin(async (tx) => {
        await tx`create schema ${tx(scope)}`
        await tx`set local search_path to ${tx(scope)}`
        await tx`create table commerce_offers(id uuid primary key default gen_random_uuid(),product_id uuid not null,metadata jsonb,status text,updated_at timestamptz)`
        const original = await tx`insert into commerce_offers(product_id,metadata,status)values
      (${product},'{"defaultOffer":true,"key":1}','active'),
      (${product},'{"defaultOffer":true,"key":2}','archived'),
      (${product},'{"defaultOffer":false,"key":3}','active'),
      (gen_random_uuid(),'{"defaultOffer":true,"key":4}','active') returning id`
        for (let run = 0; run < 2; run++)
          for (const part of ddl.split('--> statement-breakpoint')) await tx.unsafe(part)
        const rows =
          await tx`select id,metadata,status from commerce_offers order by metadata->>'key'`
        expect(rows.map((row) => row.id)).toEqual(original.map((row) => row.id))
        expect(rows.map((row) => row.status)).toEqual(['paused', 'archived', 'active', 'active'])
        expect(rows.map((row) => row.metadata.defaultOffer)).toEqual([false, false, false, true])
        expect(rows[0]!.metadata.retiredDefaultOffer.previousStatus).toBe('active')
        await tx`insert into commerce_offers(product_id,metadata,status) values (${product},'{"defaultOffer":true}','active')`
        const duplicate =
          await tx`insert into commerce_offers(product_id,metadata,status) values (${product},'{"defaultOffer":true}','active') on conflict do nothing returning id`
        expect(duplicate).toHaveLength(0)
        await tx`drop schema ${tx(scope)} cascade`
      })
    } finally {
      await sql.end()
    }
  },
)
