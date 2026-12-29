import { AccountTransport, base, part, search } from './transport'
import {
  type ShadowServicePage,
  type ShadowHostedAppInput,
  type ShadowHostedAppRelease,
  type ShadowHostedAppQuery,
  type ShadowCommunityNoteInput,
  type ShadowCommunityNote,
  type ShadowCommunityPage,
  type ShadowNoteReportInput,
  type ShadowNoteReport,
  type ShadowNotificationPage,
  type ShadowNotificationReceipt,
} from './types'

const notificationCenter = base + 'notification-center'
const hostedApps = base + 'hosted-apps'
const notes = base + 'notes'
export class CommunityMethods extends AccountTransport {
  listHostedApps(after?: string | null, options: ShadowHostedAppQuery = {}) {
    const query = new URLSearchParams()
    if (after) query.set('after', after)
    if (options.limit !== undefined) query.set('limit', String(options.limit))
    if (options.kind) query.set('kind', options.kind)
    if (options.visibility) query.set('visibility', options.visibility)
    return this.request<ShadowServicePage<ShadowHostedAppRelease>>(hostedApps + search(query), {
      signal: options.signal,
    })
  }
  getHostedApp(id: string, signal?: AbortSignal) {
    return this.request<ShadowHostedAppRelease>(hostedApps + '/' + part(id), { signal })
  }
  createHostedApp(input: ShadowHostedAppInput, signal?: AbortSignal) {
    return this.api<ShadowHostedAppRelease>(hostedApps, 'POST', input, signal)
  }
  publishHostedApp(id: string, signal?: AbortSignal) {
    return this.api<ShadowHostedAppRelease>(
      hostedApps + '/' + part(id) + '/publish',
      'POST',
      undefined,
      signal,
    )
  }
  deleteHostedApp(id: string, signal?: AbortSignal) {
    return this.api<void>(hostedApps + '/' + part(id), 'DELETE', undefined, signal)
  }
  private communityPage<T>(
    path: string,
    cursor?: string | null,
    options: { limit?: number; signal?: AbortSignal } = {},
  ) {
    const query = new URLSearchParams()
    if (cursor) query.set('cursor', cursor)
    if (options.limit !== undefined) query.set('limit', String(options.limit))
    return this.request<ShadowCommunityPage<T>>(path + search(query), { signal: options.signal })
  }
  listPlaybreak(cursor?: string | null, options?: { limit?: number; signal?: AbortSignal }) {
    return this.communityPage<ShadowCommunityNote>(base + 'playbreak', cursor, options)
  }
  createNote(input: ShadowCommunityNoteInput & { clientId?: string }, signal?: AbortSignal) {
    return this.api<ShadowCommunityNote>(notes, 'POST', input, signal)
  }
  getNote(id: string, signal?: AbortSignal) {
    return this.request<ShadowCommunityNote>(notes + '/' + part(id), { signal })
  }
  private changeNote(
    id: string,
    revision: number,
    operation: 'publish' | 'unpublish' | 'update',
    body?: ShadowCommunityNoteInput,
    signal?: AbortSignal,
  ) {
    if (!Number.isSafeInteger(revision) || revision < 1) throw TypeError('Invalid note revision')
    const action = operation === 'update' ? '' : '/' + operation
    return this.request<ShadowCommunityNote>(notes + '/' + part(id) + action, {
      method: operation === 'update' ? 'PATCH' : 'POST',
      headers: { 'If-Match': '"' + revision + '"' },
      ...(body && { body: JSON.stringify(body) }),
      signal,
    })
  }
  updateNote(id: string, revision: number, input: ShadowCommunityNoteInput, signal?: AbortSignal) {
    return this.changeNote(id, revision, 'update', input, signal)
  }
  publishNote(id: string, revision: number, signal?: AbortSignal) {
    return this.changeNote(id, revision, 'publish', undefined, signal)
  }
  unpublishNote(id: string, revision: number, signal?: AbortSignal) {
    return this.changeNote(id, revision, 'unpublish', undefined, signal)
  }
  reportNote(id: string, input: ShadowNoteReportInput, signal?: AbortSignal) {
    return this.api<void>(notes + '/' + part(id) + '/reports', 'POST', input, signal)
  }
  listNoteReports(cursor?: string | null, options?: { limit?: number; signal?: AbortSignal }) {
    return this.communityPage<ShadowNoteReport>(notes + '/reports/queue', cursor, options)
  }
  resolveNoteReport(reportId: string, signal?: AbortSignal) {
    return this.api<void>(notes + '/reports/' + part(reportId) + '/resolve', 'PUT', {}, signal)
  }
  listNotifications(
    cursor?: string | null,
    options: { limit?: number; unreadOnly?: boolean; signal?: AbortSignal } = {},
  ) {
    const params = new URLSearchParams()
    if (cursor) params.set('cursor', cursor)
    if (options.limit !== undefined) params.set('limit', String(options.limit))
    if (options.unreadOnly !== undefined) params.set('unreadOnly', String(options.unreadOnly))
    return this.request<ShadowNotificationPage>(notificationCenter + search(params), {
      signal: options.signal,
    })
  }
  readNotification(id: string) {
    return this.api<ShadowNotificationReceipt>(
      notificationCenter + '/' + part(id) + '/read',
      'PUT',
      {},
    )
  }
  /** Use the session-bound watermark from listNotifications. */
  readNotifications(through: string) {
    return this.api<ShadowNotificationReceipt>(notificationCenter + '/read-all', 'PUT', { through })
  }
}
