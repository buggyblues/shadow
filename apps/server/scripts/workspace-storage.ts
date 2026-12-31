import { parseArgs } from 'node:util'
import { z } from 'zod'
import { closeDatabaseConnections, db } from '../src/db'
import { workspaceBucket, workspaceClient } from '../src/lib/workspace-objects'
import {
  auditWorkspaceStorage,
  migrateWorkspaceBatch,
} from '../src/modules/storage/services/workspace-migration.service'

try {
  const { values } = parseArgs({
    options: {
      audit: { type: 'boolean' },
      init: { type: 'boolean' },
      apply: { type: 'boolean' },
      limit: { type: 'string', default: '100' },
    },
  })
  const limit = z.coerce.number().int().min(1).max(1000).parse(values.limit)
  if ([values.init, values.apply, values.audit].filter(Boolean).length > 1)
    throw Error('Choose one operation')
  if (values.init) {
    const bucket = workspaceBucket()
    if (!bucket) throw Error('Set SHADOW_WORKSPACE_BUCKET')
    const client = workspaceClient()
    if (!(await client.bucketExists(bucket))) await client.makeBucket(bucket)
    console.log('Workspace bucket exists. Verify private access before enabling writes.')
  } else {
    if (!process.env.DATABASE_URL) throw Error('Set DATABASE_URL')
    if (values.apply && !workspaceBucket()) throw Error('Set SHADOW_WORKSPACE_BUCKET')
    console.log(
      JSON.stringify(
        values.audit
          ? await auditWorkspaceStorage(db)
          : await migrateWorkspaceBatch(db, values.apply, limit),
      ),
    )
  }
} finally {
  await closeDatabaseConnections()
}
