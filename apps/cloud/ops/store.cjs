// Runs inside the existing account image. Only the isolated importer may write.
const { createHash } = require('node:crypto')
const { once } = require('node:events')
const { Readable } = require('node:stream')
const { isDeepStrictEqual: equal } = require('node:util')
const { Client } = require('minio')
const postgres = require('postgres')

const e = process.env
const media = 'ninoid-media'
const workspace = 'ninoid-workspaces'
const buckets = [media, workspace]
const check = (condition) => {
  if (!condition) throw Error('invariant')
}
const number = (x) => Number.isSafeInteger(x) && x >= 0
const hex = (x) => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x)

async function send(bytes) {
  if (!process.stdout.write(bytes)) await once(process.stdout, 'drain')
}
const line = (x) => send(JSON.stringify(x) + '\n')

// Frames contain one JSON line followed by the exact object lengths in that line.
// Never interpret an object key as a host filename.
const input = process.stdin[Symbol.asyncIterator]()
let buf = Buffer.alloc(0)
async function fill() {
  if (!buf.length) {
    const chunk = await input.next()
    check(!chunk.done)
    buf = chunk.value
  }
}
async function readLine() {
  const parts = []
  let bytes = 0
  for (;;) {
    await fill()
    const end = buf.indexOf(10)
    const part = end < 0 ? buf : buf.subarray(0, end)
    bytes += part.length
    check(bytes <= 64 * 1024 * 1024)
    parts.push(part)
    buf = buf.subarray(part.length + 1)
    if (end >= 0) return JSON.parse(Buffer.concat(parts).toString())
  }
}
async function* take(size) {
  while (size) {
    await fill()
    const data = buf.subarray(0, size)
    buf = buf.subarray(data.length)
    size -= data.length
    yield data
  }
}

async function inventory(s3) {
  const files = []
  for (const bucket of buckets) {
    const versioning = await s3.getBucketVersioning(bucket)
    // v1 is a mirror of the current objects, never silently lose older versions.
    check(!versioning.Status)
    for await (const o of s3.listObjectsV2(bucket, '', true)) {
      check(o.name && number(o.size) && o.etag)
      files.push({
        bucket,
        key: o.name,
        size: o.size,
        etag: o.etag,
        modified: o.lastModified.toISOString(),
      })
    }
  }
  return files
}

async function describe(s3, entry) {
  const h = await s3.statObject(entry.bucket, entry.key)
  check(h.size === entry.size && (!entry.etag || h.etag === entry.etag))
  return Object.fromEntries(
    Object.entries(h.metaData || {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
  )
}

async function database(tx, files) {
  const tables = await tx`select schemaname, tablename from pg_tables
    where schemaname not in ('pg_catalog','information_schema') and schemaname !~ '^pg_'
    order by schemaname, tablename`
  const counts = {}
  for (const t of tables) {
    const name = t.schemaname + '.' + t.tablename
    const [row] = await tx`select count(*)::text as n from ${tx(name)}`
    counts[name] = row.n
  }
  check(counts['public.users'] && counts['public.studio_projects'])
  const objects = new Map(files.map((f) => [f.bucket + '/' + f.key, f]))
  check(objects.size === files.length)
  const references = { media: 0, workspace: 0 }
  const bind = (bucket, key, bytes, sha) => {
    const file = objects.get(bucket + '/' + key)
    check(file && file.size === bytes && hex(sha))
    check(!file.sha256 || file.sha256 === sha)
    file.sha256 = sha
    references[bucket === media ? 'media' : 'workspace']++
  }
  for await (const rows of tx`select user_id, manifest from sandbox_snapshots
    where manifest is not null union all
    select user_id, manifest from cloud_harness_checkpoints`.cursor(200)) {
    for (const { user_id, manifest } of rows) {
      check(manifest.bucket === workspace && manifest.version === 1)
      for (const item of manifest.entries)
        bind(workspace, 'v1/' + user_id + '/' + item.sha256, item.bytes, item.sha256)
    }
  }
  for await (const rows of tx`select blob as data from studio_plugin_releases where blob is not null
      union all select payload from studio_media_variants
      union all select storage->'original' from community_media_blobs
      union all select storage->'file' from community_media_blobs
      union all select storage->'thumbnail' from community_media_blobs`.cursor(200)) {
    for (const { data } of rows) if (data) bind(media, data.key, data.bytes, data.sha256)
  }
  return { counts, references }
}

async function readObjects(s3, files, stream) {
  const hashes = []
  for (const file of files) {
    const data = await s3.getObject(file.bucket, file.key)
    const hash = createHash('sha256')
    let size = 0
    for await (const chunk of data) {
      size += chunk.length
      check(size <= file.size)
      hash.update(chunk)
      if (stream) await send(chunk)
    }
    const digest = hash.digest('hex')
    check(size === file.size && (!file.sha256 || file.sha256 === digest))
    check(!file.metadata.sha256 || file.metadata.sha256 === digest)
    hashes.push(digest)
  }
  return hashes
}

async function snapshot(s3, db) {
  const before = await inventory(s3)
  const files = []
  for (const f of before)
    files.push({ bucket: f.bucket, key: f.key, size: f.size, metadata: await describe(s3, f) })
  await db.begin('isolation level repeatable read read only', async (tx) => {
    const [info] = await tx`select pg_export_snapshot() as snapshot,
      current_setting('server_version_num') as version, current_database() as db,
      pg_database_size(current_database())::text as bytes`
    check(info.db === 'ninoid')
    const roles = await tx`select rolname from pg_roles where rolname !~ '^pg_'`
    check(roles.length === 1 && roles[0].rolname === 'ninoid')
    const state = await database(tx, files)
    await line({ info, state, files })
    // Keep this transaction open until pg_dump has consumed this exact snapshot.
    check((await readLine()) === 'dumped')
  })
  const hashes = await readObjects(s3, files, true)
  check(equal(before, await inventory(s3)))
  await line(hashes)
}

async function restore(s3, db) {
  const { state, files } = await readLine()
  for (const bucket of buckets) {
    check(!(await s3.bucketExists(bucket)))
    await s3.makeBucket(bucket)
  }
  const recovered = await db.begin('isolation level repeatable read read only', (tx) =>
    database(tx, files),
  )
  check(equal(state, recovered))
  for (const f of files) {
    check(buckets.includes(f.bucket) && number(f.size))
    const body = f.size ? Readable.from(take(f.size), { objectMode: false }) : Buffer.alloc(0)
    await s3.putObject(f.bucket, f.key, body, f.size, f.metadata)
    check(equal(f.metadata, await describe(s3, f)))
  }
  const expected = await readLine()
  check(equal(expected, await readObjects(s3, files, false)))
  const restored = await inventory(s3)
  check(restored.length === files.length)
  await line({
    tables: Object.keys(recovered.counts).length,
    references: recovered.references,
    objects: restored.length,
  })
}

async function main(mode) {
  const importing = mode === 'restore'
  const url = new URL(e.DATABASE_URL)
  check(url.hostname === (importing ? 'restore-db' : 'db') && url.pathname === '/ninoid')
  check(e.MINIO_ENDPOINT === (importing ? 'restore-objects' : 'objects'))
  if (importing) check(e.NINOID_DRILL === 'isolated')
  else check(e.SHADOW_CREATIVE_BUCKET === media && e.SHADOW_WORKSPACE_BUCKET === workspace)
  const s3 = new Client({
    endPoint: e.MINIO_ENDPOINT,
    port: 9000,
    useSSL: false,
    accessKey: e.MINIO_ACCESS_KEY,
    secretKey: e.MINIO_SECRET_KEY,
  })
  const db = postgres(e.DATABASE_URL, { max: 1, connect_timeout: 5, onnotice: () => {} })
  try {
    if (mode === 'snapshot') await snapshot(s3, db)
    else if (importing) await restore(s3, db)
    else {
      check(mode === 'probe')
      const [stats] = await db`select count(*)::int as connections,
        current_setting('max_connections')::int as capacity from pg_stat_activity
        where backend_type='client backend'`
      for (const b of buckets) check(await s3.bucketExists(b))
      const grants = Object.fromEntries(
        ['WORKSPACE', 'SANDBOX', 'SANDBOX_CODE', 'HARNESS', 'ACCESS', 'APP'].map((k) => [
          k,
          (e['SHADOW_' + k + '_USERS'] || '').split(',').filter((s) => s.trim()).length,
        ]),
      )
      const users = (key) =>
        (e['SHADOW_' + key + '_USERS'] || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .sort()
      const actors = users('ACCESS')
      let desktop
      if (actors.length) {
        const routes = Object.entries(JSON.parse(e.SHADOW_ACCESS_ROUTES || '{}'))
        const same = equal(actors, users('SANDBOX')) && equal(actors, users('SANDBOX_CODE'))
        const [node, url] = routes[0] || []
        const valid =
          routes.length === 1 &&
          url === e.SHADOW_ACCOUNT_ORIGIN.replace(/^https:/, 'wss:') + '/access'
        const [state] = valid
          ? await db`select exists (
          select 1 from cloud_access_nodes where daemon=${node} and slots>0
          and expires_at>clock_timestamp() and users_allowed @> ${db.json(actors)}::jsonb
          and users_allowed <@ ${db.json(actors)}::jsonb) as online`
          : []
        if (same && state?.online)
          desktop = createHash('sha256').update(actors.join(',')).digest('hex')
      }
      await line({ ...stats, grants, desktop })
    }
  } finally {
    await db.end({ timeout: 2 })
  }
}

// Only safe stage names leave the container on failure.
main(process.argv[1]).then(
  () => process.exit(0),
  () => {
    process.stderr.write('Storage or snapshot verification failed\n')
    process.exit(1)
  },
)
