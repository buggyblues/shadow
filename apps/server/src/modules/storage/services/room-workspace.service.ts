import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { manifestSchema, workspaceBucket } from '../../../lib/workspace-objects'
import { type Entry, verifiedBytes } from '../../../lib/workspace-transfer'
import { liveAfterLock, ownsComputer } from '../../compute/services/compute-fence'
import type { AccessGrant } from '../../compute/services/computer-access.service'
import { changedObjects, uploadObject } from '../../agents/services/harness-checkpoint.service'
import { commitTree } from './shared-workspace.service'
import { lockOwner, preflight } from './workspace-quota.service'

const inspect = promisify(execFile)
// Paths are arguments, never interpolated into the program. Read only regular
// files below /work and recheck the digest as each object leaves the container.
const scan = `
const fs=require('node:fs'),crypto=require('node:crypto')
let total=0
const entries=[]
async function visit(name,output=false){
 const path='/work/'+name
 if(!name||name.split('/').length>32||fs.realpathSync(path)!==path)throw Error()
 const info=fs.lstatSync(path)
 if(info.isDirectory()&&!output){
  for(const child of fs.readdirSync(path).sort())await visit(name+'/'+child)
  return
 }
 if(!info.isFile()||info.nlink!==1||entries.length>=1024||(total+=info.size)>268435456)throw Error()
 const stream=fs.createReadStream(path,{flags:fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK})
 if(output)return require('node:stream/promises').pipeline(stream,process.stdout)
 const hash=crypto.createHash('sha256')
 for await(const part of stream)hash.update(part)
 entries.push({name,bytes:info.size,sha256:hash.digest('hex'),binary:true})
}
async function main(){
 if(process.argv[1])return visit(process.argv[1],true)
 for(const child of fs.readdirSync('/work').sort())await visit(child)
 console.log(JSON.stringify(entries))
}
main().catch(()=>process.exit(1))
`

async function assertWriter(
  store: Pick<Database, 'execute'>,
  g: AccessGrant,
  publish: boolean,
  savedHome = false,
) {
  const [valid] = g.hostingId
    ? await store.execute(
        sql`select 1 where ${liveAfterLock(sql`
      select l.expires_at from cloud_harness_leases l join cloud_hostings h on h.id=l.hosting_id
      join cloud_computers c on c.hosting_id=h.id and c.user_id=h.user_id
      where h.id=${g.hostingId} and h.user_id=${g.userId} and l.token=${g.lease} and l.daemon=h.daemon
        and c.id=${g.id} and c.workspace_id=${g.workspaceId} and c.destroyed_at is null and not c.agent_enabled
        and h.generation=${g.generation} and h.desired='running'
        and not exists(select 1 from cloud_workstations where computer_id=${g.id})
      for share of l
    `)}`,
      )
    : await store.execute(sql`
      ${
        publish
          ? sql`update cloud_workstations set last_sync_at=clock_timestamp(),
             issue=case when retain_home is true and not ${savedHome} then issue else null end`
          : sql`select 1 from cloud_workstations`
      }
      where ${ownsComputer(g)} and (phase='draining' or (phase='ready' and desired='running' and generation=epoch))
      ${publish ? sql`returning 1` : sql``}`)
  if (!valid) throw Error('Lease changed')
}

export async function syncRoom(
  db: Database,
  g: AccessGrant,
  cid: string,
  base: Entry[],
  savedHome = false,
) {
  const bucket = workspaceBucket()
  if (!bucket) throw Error('Missing RustFS')
  const { stdout } = await inspect('docker', ['exec', cid, 'node', '-e', scan], {
    timeout: 60000,
    maxBuffer: 3145728,
  })
  const { entries } = manifestSchema.parse({ bucket, entries: JSON.parse(stdout), version: 1 })
  const uploads = changedObjects(entries, base)
  if (uploads.length) await assertWriter(db, g, false)
  for (const entry of uploads) await uploadObject(g.userId, cid, entry, ['node', '-e', scan, '--'])
  // The merge discards unchanged local paths. Their previous revision may
  // already have been collected while this workstation was disconnected.
  const before = new Map(base.map((e) => [e.name, e.sha256]))
  const changed = entries.filter((e) => before.get(e.name) !== e.sha256)
  const result = await db.transaction(async (tx) => {
    const verified = await preflight(tx, g.userId, {
      files: null,
      manifest: { bucket, version: 1, entries: changed },
    })
    if (!verified) throw Error('Workspace quota exceeded')
    await lockOwner(tx, g.userId)
    // Merge and charge quota inside this transaction, but keep the lease row
    // free for heartbeats until the last statement. Loss of authority rolls
    // everything back, including the snapshot triggers and sync timestamp.
    const merged = await commitTree(tx, g.userId, g.workspaceId, base, entries, verified)
    await assertWriter(tx, g, true, savedHome)
    return merged
  })
  if (result.reload) {
    try {
      await pull(cid, g.userId, entries, result.entries)
    } catch {
      return { ...result, entries }
    }
  }
  return { ...result, reload: false }
}

// Apply complete files by rename, only if the old digest still matches. A
// concurrent local edit is left in place for the next three-way merge.
const apply = String.raw`
import os, sys, tempfile, hashlib, json, stat
from pathlib import Path
stream=sys.stdin.buffer
for item in json.loads(stream.readline()):
    path=Path('/work')/item['name']
    if not path.is_relative_to('/work') or path.resolve()!=path:
        raise ValueError()
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
        staged=Path(tmp)/'file'
        if item.get('sha256'):
            digest=hashlib.sha256()
            remain=item['bytes']
            with staged.open('xb') as out:
                while remain:
                    part=stream.read(min(remain,65536))
                    if not part: raise EOFError()
                    out.write(part)
                    digest.update(part)
                    remain-=len(part)
            if digest.hexdigest()!=item['sha256']: raise ValueError()
        if item.get('old'):
            info=path.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_nlink!=1: raise ValueError()
            with path.open('rb') as f:
                if hashlib.file_digest(f,'sha256').hexdigest()!=item['old']: raise ValueError()
            if item.get('sha256'): staged.replace(path)
            else: path.unlink()
        else: os.link(staged,path)
`
async function pull(cid: string, userId: string, local: Entry[], remote: Entry[]) {
  const byName = new Map(local.map((e) => [e.name, e]))
  const incoming = remote.filter((e) => byName.get(e.name)?.sha256 !== e.sha256)
  const names = new Set(remote.map((e) => e.name))
  const changes = [
    ...local.filter((e) => !names.has(e.name)).map((e) => ({ name: e.name, old: e.sha256 })),
    ...incoming.map((e) => ({ ...e, old: byName.get(e.name)?.sha256 })),
  ]
  async function* stream() {
    yield Buffer.from(JSON.stringify(changes) + '\n')
    for (const e of incoming) yield* verifiedBytes(userId, e)
  }
  const job = spawn('docker', ['exec', '-i', cid, 'python3', '-I', '-c', apply], {
    stdio: ['pipe', 'ignore', 'ignore'],
    timeout: 90000,
  })
  const [done] = await Promise.all([once(job, 'close'), pipeline(stream(), job.stdin)])
  if (done[0] !== 0) throw Error('Concurrent room edit')
}
