import { randomUUID } from 'node:crypto'
import { workspaceClient } from '../../src/lib/workspace-objects'

// Only test-owned, freshly created buckets are ever removed.
export async function messageBucket() {
  const store = workspaceClient()
  const bucket = 'shadow-im-' + randomUUID()
  await store.makeBucket(bucket)
  const previous = process.env.SHADOW_WORKSPACE_BUCKET
  process.env.SHADOW_WORKSPACE_BUCKET = bucket
  return async () => {
    if (previous === undefined) delete process.env.SHADOW_WORKSPACE_BUCKET
    else process.env.SHADOW_WORKSPACE_BUCKET = previous
    const keys: string[] = []
    for await (const entry of store.listObjectsV2(bucket, '', true))
      if (entry.name) keys.push(entry.name)
    if (keys.length) await store.removeObjects(bucket, keys)
    await store.removeBucket(bucket)
  }
}
