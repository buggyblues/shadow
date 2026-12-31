import { sql } from 'drizzle-orm'
import { unavailable, type ProjectQuery } from './project-services'
import { lockOwner } from '../../storage/services/workspace-quota.service'
import { readMessageFile } from '../../storage/services/message-files'
// Called while the channel is write locked. Lock uploaders in a consistent
// order with concurrent workspace publishers and the physical object sweep.
// Deleting the attachment cascades to the accounting trigger. A digest still
// used by any other attachment, snapshot or checkpoint remains pinned.
export async function releaseAttachments(tx: ProjectQuery, room: string, message?: string) {
  const source = sql`attachments a JOIN messages m ON m.id=a.message_id
    JOIN project_attachment_objects o ON o.attachment_id=a.id
    WHERE m.channel_id=${room}::uuid AND m.project_position IS NOT NULL
    ${message ? sql`AND m.id=${message}::uuid` : sql``}`
  const owners = await tx.execute<{ id: string }>(
    sql`SELECT DISTINCT o.user_id AS id FROM ${source} ORDER BY id`,
  )
  if (!owners.length) return
  for (const { id } of owners) await lockOwner(tx, id)
  await tx.execute(sql`DELETE FROM attachments WHERE id IN (SELECT a.id FROM ${source})`)
}

export async function downloadAttachment(
  tx: ProjectQuery,
  room: string,
  message: string,
  attachment: string,
  head = false,
) {
  return (await readMessageFile(tx, room, message, attachment, 'project', head)) ?? unavailable()
}
