// Replay the SQL distributed with the production package. The baseline has
// neither a second checkout nor a separate copy of the historical schema.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

async function originalDatabase(sql, migrations, require, compute) {
  const { drizzle } = require('drizzle-orm/postgres-js')
  const { migrate } = require('drizzle-orm/postgres-js/migrator')
  const journal = JSON.parse(await readFile(join(migrations, 'meta/_journal.json'), 'utf8'))
  const canonical = journal.entries
  const total = canonical.length
  journal.entries = journal.entries.filter((row) => row.idx <= 170)
  assert.equal(journal.entries.at(-1).tag, '0170_computer_apps')
  if (compute) {
    // Exactly the three Linux changes distributed after the shared 0170 cut.
    for (const [idx, when] of [
      [187, 1798412760000],
      [191, 1798417410000],
      [209, 1798452280000],
    ]) {
      journal.entries.push({ ...canonical[idx], idx: journal.entries.length, when })
    }
  }
  const directory = await mkdtemp(join(tmpdir(), 'account-migrations-'))
  try {
    await mkdir(join(directory, 'meta'))
    await writeFile(join(directory, 'meta/_journal.json'), JSON.stringify(journal))
    for (const { tag } of journal.entries) {
      assert.match(tag, /^\w+$/)
      await copyFile(join(migrations, tag + '.sql'), join(directory, tag + '.sql'))
    }
    await migrate(drizzle(sql), { migrationsFolder: directory })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
  return { before: journal.entries.length, total, canonical }
}

async function fixtures(sql, passwordHash) {
  return sql.begin(async (tx) => {
    const [seller, buyer] = await tx`insert into users(username,email,password_hash)
      values ('before_owner','Before@upgrade.invalid',${passwordHash}),
             ('before_buyer','before@upgrade.invalid',${passwordHash}) returning id`
    await tx`insert into account_profiles(user_id,handle)values(${seller.id},'original-handle')`
    await tx`insert into invite_codes(code,created_by,used_by,used_at,is_active)
      values('TEST0170',${seller.id},${buyer.id},now(),false)`
    await tx`insert into friendships(requester_id,addressee_id,status)values(${seller.id},${buyer.id},'accepted')`
    const [team] =
      await tx`insert into servers(name,invite_code,owner_id)values('Test','Test0426',${seller.id})returning id`
    await tx`insert into members(server_id,user_id,role)values(${team.id},${seller.id},'owner'),(${team.id},${buyer.id},'member')`
    const [room] =
      await tx`insert into channels(server_id,name)values(${team.id},'general')returning id`
    await tx`insert into messages(channel_id,author_id,content)values(${room.id},${buyer.id},'Existing message')`
    const [shop] =
      await tx`insert into shops(name,scope_kind,owner_user_id)values('Store','user',${seller.id})returning id`
    const [product] =
      await tx`insert into products(shop_id,name,slug,base_price)values(${shop.id},'Download','download',15)returning id`
    for (const price of [15, 20]) {
      await tx`insert into commerce_offers(shop_id,product_id,price_override,metadata)values(${shop.id},${product.id},${price},'{"defaultOffer":true}')`
    }
    const [order] =
      await tx`insert into orders(order_no,shop_id,buyer_id,total_amount,status,paid_at)
      values('before-0001',${shop.id},${buyer.id},15,'paid',now())returning id`
    await tx`insert into order_items(order_id,product_id,product_name,price)values(${order.id},${product.id},'Download',15)`
    await tx`insert into reviews(product_id,order_id,user_id,rating,content)
      values(${product.id},${order.id},${buyer.id},5,'[ANON] Legacy feedback')`
    await tx`insert into entitlements(user_id,shop_id,scope_kind,product_id,order_id,resource_type,resource_id,capability)
      values(${buyer.id},${shop.id},'user',${product.id},${order.id},'template','demo','use')`
    const [wallet] =
      await tx`insert into wallets(user_id,balance)values(${buyer.id},85)returning id`
    await tx`insert into wallet_transactions(wallet_id,type,amount,balance_after,reference_type,reference_id)
      values(${wallet.id},'topup',100,100,'test',gen_random_uuid()),(${wallet.id},'purchase',-15,85,'order',${order.id})`
    await tx`insert into agent_listings(owner_id,title,listing_status,pricing_version,hourly_rate)
      values(${seller.id},'Old rate','active',1,8)`
    return { seller: seller.id, buyer: buyer.id, channel: room.id, order: order.id, shop: shop.id }
  })
}

async function verifyLedger(sql) {
  const [summary] =
    await sql`select w.balance, w.frozen_amount, count(t.id)::int entries, sum(t.amount)::int net
    from wallets w join wallet_transactions t on t.wallet_id=w.id
    join users u on u.id=w.user_id where u.username='before_buyer' group by w.id`
  assert.deepEqual(summary, { balance: 85, frozen_amount: 0, entries: 2, net: 85 })
}

export async function verifyUpgrade(options) {
  await upgrade(options, false)
  await upgrade(options, true)
}

async function upgrade({ control, require, url, env, start, call }, compute) {
  const target = new URL(url)
  const name = 'upgrade_' + randomUUID().replaceAll('-', '')
  target.pathname = '/' + name
  const boot = () => start('platform-api.js', { ...env, DATABASE_URL: target.href })
  await control.unsafe('CREATE DATABASE ' + name)
  try {
    const sql = require('postgres')(target.href, { max: 1, onnotice: () => {} })
    try {
      const { before, total, canonical } = await originalDatabase(
        sql,
        env.MIGRATIONS_DIR,
        require,
        compute,
      )
      const password = randomUUID()
      const old = await fixtures(sql, await require('bcryptjs').hash(password, 12))
      const count = async () =>
        (await sql`select count(*)::int n from drizzle.__drizzle_migrations`)[0].n
      const history = async () =>
        Array.from(
          await sql`select hash,created_at from drizzle.__drizzle_migrations order by created_at`,
        )
      if (compute) {
        await sql`insert into cloud_drive_plans(user_id,capacity_mib,max_entries,max_drives)
          values(${old.buyer},4096,400000,2)`
        const [{ hash }] =
          await sql`select hash from drizzle.__drizzle_migrations where created_at=1798412760000`
        await sql`update drizzle.__drizzle_migrations set hash='unknown' where created_at=1798412760000`
        await boot().rejected('COMPUTE_HISTORY_CONFLICT')
        assert.equal(await count(), before)
        await sql`update drizzle.__drizzle_migrations set hash=${hash} where created_at=1798412760000`
      }
      const original = await history()
      await boot().rejected('AMBIGUOUS_ACCOUNT_EMAIL')
      assert.deepEqual(await history(), original)
      assert.equal(await count(), before)
      await verifyLedger(sql)
      // In this disposable fixture the second owner has proved a different address.
      const email = 'fixed-buyer@upgrade.invalid'
      await sql`update users set email=${email} where id=${old.buyer}`
      const server = boot()
      try {
        await server.ready('Ninoid account service ready')
        assert.equal(await count(), total)
        assert.deepEqual(
          (await history()).map((row) => Number(row.created_at)),
          canonical.map((entry) => entry.when),
        )
        if (compute) {
          const [plan] = await sql`select * from cloud_drive_plans where user_id=${old.buyer}`
          assert.equal(plan.capacity_mib, 4096)
          assert.equal(plan.max_drives, 2)
          const [provider] =
            await sql`select family from workload_model_origin_v2('ninoid.model-providers:openai','openai','https://api.openai.com/v1')`
          assert.equal(provider.family, 'openai')
        }
        const { data, cookie } = await call('/api/auth/sign-in/email', '', { email, password })
        assert.equal(data.user.id, old.buyer)
        assert.ok(cookie)
        const get = async (path) => (await call('/api/v1/business' + path, cookie)).data
        assert.equal((await get('/wallet')).balance, 85)
        const membership = await get('/membership/me')
        assert.equal(membership.isMember, true)
        assert.equal(membership.source, 'invite')
        assert.notEqual(membership.autoRenew, true)
        assert.equal((await get('/friends'))[0].user.id, old.seller)
        assert.equal(
          (await get('/channels/' + old.channel + '/messages')).messages[0].content,
          'Existing message',
        )
        const order = await get('/orders/' + old.order)
        assert.equal(order.totalAmount, 15)
        assert.equal(order.status, 'paid')
        const [review] = await get('/orders/' + old.order + '/reviews')
        assert.equal(review.isAnonymous, true)
        assert.equal(review.content, 'Legacy feedback')
        assert.equal(Object.hasOwn(review, 'userId'), false)
        assert.equal(Object.hasOwn(review, 'orderId'), false)
        assert.equal(
          (
            await get(
              '/access?resourceType=template&resourceId=demo&capability=use&shopId=' + old.shop,
            )
          ).allowed,
          true,
        )
        await verifyLedger(sql)
        const [owner] = await sql`select handle from account_profiles where user_id=${old.seller}`
        assert.equal(owner.handle, 'original-handle')
        const [listing] = await sql`select * from agent_listings where owner_id=${old.seller}`
        assert.equal(listing.listing_status, 'closed')
        assert.ok(!Object.hasOwn(listing, 'pricing_version'))
        const [prices] = await sql`select to_regclass('agent_listing_retired_prices') as name`
        assert.equal(prices.name, null)
        const offers =
          await sql`select status from commerce_offers where shop_id=${old.shop} and metadata->'retiredDefaultOffer'->>'reason'='multiple_defaults'`
        assert.deepEqual(
          offers.map((row) => row.status),
          ['paused', 'paused'],
        )
      } finally {
        await server.stop()
      }
      if (compute) {
        const after = await history()
        const restart = boot()
        try {
          await restart.ready('Ninoid account service ready')
          assert.deepEqual(await history(), after)
        } finally {
          await restart.stop()
        }
        console.log(
          'Verified Linux upgrade, journal integrity, retained drive plan and native provider, safe retry and restart',
        )
      }
      console.log(
        'Verified baseline upgrade, blocked duplicate email, preserved login, invited membership, contacts, chat, ledger, purchase and rights, paused ambiguous prices',
      )
    } finally {
      await sql.end()
    }
  } finally {
    await control.unsafe('DROP DATABASE ' + name)
  }
}
