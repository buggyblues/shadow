import type {
  ShadowAccessRequest,
  ShadowAccessTicket,
  ShadowAgentHistory,
  ShadowAgentTrigger,
  ShadowAgentTurn,
  ShadowAgentTurnInput,
  ShadowAppDomain,
  ShadowAppLogs,
  ShadowApplicationChange,
  ShadowApplicationCreate,
  ShadowApplicationGrant,
  ShadowApplicationLaunch,
  ShadowApplicationLogs,
  ShadowApplicationQuery,
  ShadowApplicationReceipt,
  ShadowAppReceipt,
  ShadowComputerAction,
  ShadowComputerApplication,
  ShadowComputerControl,
  ShadowComputerControlInput,
  ShadowHarnessRelease,
  ShadowHosting,
  ShadowHostingAction,
  ShadowHostingDetail,
  ShadowHostingReceipt,
  ShadowProjectRoom,
  ShadowRuntimeSpec,
  ShadowSandboxArtifact,
  ShadowSandboxFile,
  ShadowSandboxJob,
  ShadowSandboxLogs,
  ShadowSandboxPathChange,
  ShadowSandboxRequest,
  ShadowSandboxRevision,
  ShadowSandboxSnapshot,
  ShadowSandboxUsage,
  ShadowSandboxWorkspace,
  ShadowTriggerAction,
  ShadowTriggerInput,
  ShadowTriggerReceipt,
  ShadowTriggerResult,
} from './types'

type PageOptions<C = string> = { limit?: number; cursor?: C | null }
type Page<T> = { items: T[]; next: string | null }
function pageQuery({ limit = 30, cursor }: PageOptions<string | number>) {
  const search = new URLSearchParams({ limit: String(limit) })
  if (cursor != null) search.set('cursor', String(cursor))
  return '?' + search.toString()
}

// Only the first page supplies the inventory metadata. Require explicit
// termination so a malformed continuation cannot silently truncate a read.
async function collectCloudPages<
  C extends string | number,
  K extends 'computers' | 'items' | 'revisions',
  T extends Record<K, unknown[]> & { next: C | null },
>(field: K, read: (cursor?: C) => Promise<T>) {
  let page = await read()
  const rows: unknown[] = []
  const visited = new Set<C>()
  if (!page) throw new Error('CLOUD_PAGE_INVALID')
  const { next: _next, ...head } = page
  let previousRevision = Infinity
  for (;;) {
    const items = page?.[field]
    if (!Array.isArray(items) || items.length > 100) throw new Error('CLOUD_PAGE_INVALID')
    rows.push(...items)
    const cursor = page.next
    if (cursor === null) return { ...head, [field]: rows }
    if (!items.length || visited.has(cursor)) throw new Error('CLOUD_CURSOR_INVALID')
    if (field === 'revisions') {
      if (
        typeof cursor !== 'number' ||
        !Number.isSafeInteger(cursor) ||
        cursor < 1 ||
        cursor >= previousRevision
      )
        throw new Error('CLOUD_CURSOR_INVALID')
      previousRevision = cursor
    } else if (typeof cursor !== 'string' || !cursor.trim()) throw new Error('CLOUD_CURSOR_INVALID')
    visited.add(cursor)
    page = await read(cursor)
  }
}

/** The same resource protocol is available with first-party session or explicit token authentication. */
export abstract class CloudOperations {
  protected abstract request<T>(path: string, init?: RequestInit): Promise<T>
  protected abstract requestRaw(path: string, init?: RequestInit): Promise<Response>

  protected cloudPart(id: string) {
    if (!id || id === '.' || id === '..') throw TypeError('Invalid route segment')
    return encodeURIComponent(id)
  }

  async getComputerControlPage(
    options: PageOptions = {},
  ): Promise<ShadowComputerControl & { next: string | null }> {
    return this.request('/api/cloud/computers' + pageQuery(options))
  }
  async getComputerControl(): Promise<ShadowComputerControl> {
    return collectCloudPages('computers', (cursor?: string) =>
      this.getComputerControlPage({ cursor, limit: 100 }),
    )
  }
  async createManagedComputer(
    input: ShadowComputerControlInput,
    key: string,
  ): Promise<{ id: string; workspaceId: string }> {
    return this.request('/api/cloud/computers', {
      method: 'POST',
      headers: { 'Idempotency-Key': key },
      body: JSON.stringify(input),
    })
  }
  async provisionComputerRuntime(
    id: string,
    spec?: ShadowRuntimeSpec,
  ): Promise<{ id: string; generation: number }> {
    return this.request('/api/cloud/computers/' + this.cloudPart(id) + '/runtime', {
      method: 'PUT',
      body: JSON.stringify({ spec }),
    })
  }

  /** Requires the owner's live first-party session. Launch links contain no credentials. */
  async listComputerApplications(query: ShadowApplicationQuery = {}): Promise<{
    items: ShadowComputerApplication[]
    total: number
    settings: { domains: boolean; variables: boolean }
  }> {
    const search = new URLSearchParams()
    for (const [key, value] of Object.entries(query))
      if (value !== undefined) search.set(key, String(value))
    return this.request('/api/cloud/computers/apps' + (search.size ? '?' + search.toString() : ''))
  }
  async getComputerApplication(id: string): Promise<ShadowComputerApplication> {
    return this.request('/api/cloud/computers/apps/' + this.cloudPart(id))
  }
  async getApplicationProjects(
    computerId: string,
    q = '',
  ): Promise<{ items: { id: string; name: string }[] }> {
    return this.request(
      '/api/cloud/computers/apps/projects/' +
        this.cloudPart(computerId) +
        (q ? '?' + new URLSearchParams({ q }) : ''),
    )
  }
  async getApplicationLogs(id: string): Promise<ShadowApplicationLogs> {
    return this.request('/api/cloud/computers/apps/' + this.cloudPart(id) + '/logs')
  }
  applicationLaunchPath(id: string): string {
    return '/api/cloud/computers/apps/' + this.cloudPart(id) + '/open'
  }
  /** Keep the one-use ticket in memory and POST it to the isolated app origin. */
  async beginApplicationVisit(id: string, signal?: AbortSignal): Promise<ShadowApplicationLaunch> {
    return this.request(this.applicationLaunchPath(id), { method: 'POST', body: '{}', signal })
  }
  async createComputerApplication(
    input: ShadowApplicationCreate,
  ): Promise<ShadowApplicationReceipt> {
    return this.request('/api/cloud/computers/apps', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  }
  async changeComputerApplication(
    id: string,
    input: ShadowApplicationChange,
  ): Promise<ShadowApplicationReceipt> {
    return this.request('/api/cloud/computers/apps/' + this.cloudPart(id), {
      method: 'POST',
      body: JSON.stringify(input),
    })
  }

  async publishComputerApp(
    id: string,
    generation: number,
    revision: number,
    entry = 'auto',
    env?: Record<string, string | null>,
  ): Promise<ShadowAppReceipt> {
    return this.request('/api/cloud/computers/' + this.cloudPart(id) + '/app', {
      method: 'PUT',
      body: JSON.stringify({ generation, revision, entry, env }),
    })
  }
  async bindComputerDomain(
    id: string,
    generation: number,
    domain: string,
  ): Promise<ShadowAppDomain> {
    return this.request('/api/cloud/computers/' + this.cloudPart(id) + '/app/domain', {
      method: 'PUT',
      body: JSON.stringify({ generation, domain }),
    })
  }
  async verifyComputerDomain(
    id: string,
    generation: number,
    domain: string,
  ): Promise<ShadowAppDomain> {
    return this.request('/api/cloud/computers/' + this.cloudPart(id) + '/app/domain', {
      method: 'POST',
      body: JSON.stringify({ generation, domain }),
    })
  }
  async removeComputerDomain(id: string, generation: number, domain: string): Promise<void> {
    await this.request('/api/cloud/computers/' + this.cloudPart(id) + '/app/domain', {
      method: 'DELETE',
      body: JSON.stringify({ generation, domain }),
    })
  }
  async getComputerAppLogs(id: string): Promise<ShadowAppLogs> {
    return this.request('/api/cloud/computers/' + this.cloudPart(id) + '/app/logs')
  }
  async rollbackComputerApp(
    id: string,
    generation: number,
    rollbackTo: number,
  ): Promise<ShadowAppReceipt> {
    return this.request('/api/cloud/computers/' + this.cloudPart(id) + '/app', {
      method: 'POST',
      body: JSON.stringify({ generation, rollbackTo }),
    })
  }
  async unpublishComputerApp(id: string, generation: number): Promise<ShadowAppReceipt> {
    return this.request('/api/cloud/computers/' + this.cloudPart(id) + '/app', {
      method: 'DELETE',
      body: JSON.stringify({ generation }),
    })
  }
  async createComputerAccess(id: string, input: ShadowAccessRequest): Promise<ShadowAccessTicket> {
    return this.request('/api/cloud/computers/' + this.cloudPart(id) + '/access', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  }
  async controlManagedComputer(
    id: string,
    input: ShadowComputerAction,
  ): Promise<{ id: string; generation: number; action: ShadowComputerAction['action'] }> {
    return this.request('/api/cloud/computers/' + this.cloudPart(id) + '/actions', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  }
  async provisionComputerHosting(
    id: string,
    revision: number,
    releaseId: string,
  ): Promise<{ hostingId: string }> {
    return this.request('/api/cloud/computers/' + this.cloudPart(id) + '/hosting', {
      method: 'PUT',
      body: JSON.stringify({ revision, releaseId }),
    })
  }

  async listHarnessReleases(): Promise<ShadowHarnessRelease[]> {
    return this.request('/api/cloud/hostings/releases')
  }
  async listHostings(): Promise<ShadowHosting[]> {
    return (
      await collectCloudPages('items', (cursor?: string) =>
        this.listHostingsPage({ cursor, limit: 100 }),
      )
    ).items
  }
  async listHostingsPage(options: PageOptions = {}): Promise<Page<ShadowHosting>> {
    return this.request('/api/cloud/hostings' + pageQuery(options))
  }
  async getHostingPage(
    id: string,
    options: PageOptions<number> = {},
  ): Promise<ShadowHostingDetail & { next: number | null }> {
    return this.request('/api/cloud/hostings/' + this.cloudPart(id) + pageQuery(options))
  }
  async getHosting(id: string): Promise<ShadowHostingDetail> {
    return collectCloudPages('revisions', (cursor?: number) =>
      this.getHostingPage(id, { cursor, limit: 100 }),
    )
  }
  private hostingMutation(path: string, body: object, key: string): Promise<ShadowHostingReceipt> {
    return this.request('/api/cloud/hostings' + path, {
      method: 'POST',
      headers: { 'Idempotency-Key': key },
      body: JSON.stringify(body),
    })
  }
  async createHosting(name: string, releaseId: string, key: string) {
    return this.hostingMutation('', { name, releaseId }, key)
  }
  async publishHostingRevision(id: string, generation: number, releaseId: string, key: string) {
    return this.hostingMutation(
      '/' + this.cloudPart(id) + '/revisions',
      { generation, releaseId },
      key,
    )
  }
  async controlHosting(id: string, action: ShadowHostingAction, key: string) {
    return this.hostingMutation('/' + this.cloudPart(id) + '/actions', action, key)
  }

  async getSandboxUsage(): Promise<ShadowSandboxUsage> {
    return this.request('/api/cloud/sandbox-workspaces/quota/usage')
  }
  private sandboxFileUrl(id: string, revision: number, path: string) {
    return (
      '/api/cloud/sandbox-workspaces/' +
      this.cloudPart(id) +
      '/file?revision=' +
      revision +
      '&path=' +
      encodeURIComponent(path)
    )
  }
  async uploadSandboxFile(
    id: string,
    revision: number,
    path: string,
    body: Blob | ArrayBuffer,
    signal?: AbortSignal,
  ): Promise<ShadowSandboxRevision> {
    const res = await this.requestRaw(this.sandboxFileUrl(id, revision, path), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body,
      signal,
    })
    return res.json()
  }
  async downloadSandboxFile(
    id: string,
    revision: number,
    path: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    return this.requestRaw(this.sandboxFileUrl(id, revision, path), { signal })
  }
  async deleteSandboxFile(
    id: string,
    revision: number,
    path: string,
  ): Promise<ShadowSandboxRevision> {
    return this.request(this.sandboxFileUrl(id, revision, path), { method: 'DELETE' })
  }

  async createSandboxWorkspace(
    name: string,
    files: ShadowSandboxFile[] = [],
  ): Promise<ShadowSandboxWorkspace> {
    return this.request('/api/cloud/sandbox-workspaces', {
      method: 'POST',
      body: JSON.stringify({ name, files }),
    })
  }
  async listSandboxWorkspaces(): Promise<ShadowSandboxWorkspace[]> {
    return (
      await collectCloudPages('items', (cursor?: string) =>
        this.listSandboxWorkspacesPage({ cursor, limit: 100 }),
      )
    ).items
  }
  async listSandboxWorkspacesPage(
    options: PageOptions = {},
  ): Promise<Page<ShadowSandboxWorkspace>> {
    return this.request('/api/cloud/sandbox-workspaces' + pageQuery(options))
  }
  async listSandboxHistory(
    id: string,
    before?: number,
  ): Promise<{ items: ShadowSandboxWorkspace[]; next: number | null }> {
    return this.request(
      '/api/cloud/sandbox-workspaces/' +
        this.cloudPart(id) +
        '/history' +
        (before === undefined ? '' : '?before=' + before),
    )
  }
  async restoreSandboxWorkspace(
    id: string,
    revision: number,
    from: number,
  ): Promise<ShadowSandboxWorkspace> {
    return this.request('/api/cloud/sandbox-workspaces/' + this.cloudPart(id) + '/restore', {
      method: 'POST',
      body: JSON.stringify({ revision, from }),
    })
  }
  async changeSandboxPaths(
    id: string,
    revision: number,
    change: ShadowSandboxPathChange,
  ): Promise<ShadowSandboxRevision> {
    return this.request('/api/cloud/sandbox-workspaces/' + this.cloudPart(id) + '/paths', {
      method: 'POST',
      body: JSON.stringify({ revision, change }),
    })
  }
  async getSandboxWorkspace(id: string, revision?: number): Promise<ShadowSandboxSnapshot> {
    const query = revision === undefined ? '' : '?revision=' + revision
    return this.request('/api/cloud/sandbox-workspaces/' + this.cloudPart(id) + query)
  }
  async replaceSandboxWorkspace(
    id: string,
    revision: number,
    files: ShadowSandboxFile[],
  ): Promise<ShadowSandboxRevision> {
    return this.request('/api/cloud/sandbox-workspaces/' + this.cloudPart(id), {
      method: 'PUT',
      body: JSON.stringify({ revision, files }),
    })
  }

  async submitSandboxJob(
    data: ShadowSandboxRequest,
    idempotencyKey: string,
  ): Promise<ShadowSandboxJob> {
    return this.request('/api/cloud/sandbox-jobs', {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify(data),
    })
  }

  async getSandboxJob(id: string): Promise<ShadowSandboxJob> {
    return this.request(`/api/cloud/sandbox-jobs/${this.cloudPart(id)}`)
  }

  async cancelSandboxJob(id: string): Promise<ShadowSandboxJob> {
    return this.request(`/api/cloud/sandbox-jobs/${this.cloudPart(id)}/cancel`, {
      method: 'POST',
    })
  }

  async getSandboxJobLogs(id: string): Promise<ShadowSandboxLogs> {
    return this.request(`/api/cloud/sandbox-jobs/${this.cloudPart(id)}/logs`)
  }

  async getSandboxJobArtifact(id: string): Promise<ShadowSandboxArtifact> {
    return this.request(`/api/cloud/sandbox-jobs/${this.cloudPart(id)}/artifact`)
  }
  async listApplicationGrants(id: string): Promise<{ sessions: ShadowApplicationGrant[] }> {
    return this.request('/api/cloud/computers/' + this.cloudPart(id) + '/applications')
  }
  async approveApplicationGrant(id: string, challenge: string): Promise<ShadowApplicationGrant> {
    return this.request('/api/cloud/computers/' + this.cloudPart(id) + '/applications', {
      method: 'POST',
      body: JSON.stringify({ challenge }),
    })
  }
  async revokeApplicationGrant(id: string, grantId: string): Promise<{ id: string }> {
    return this.request(
      '/api/cloud/computers/' + this.cloudPart(id) + '/applications/' + this.cloudPart(grantId),
      { method: 'DELETE' },
    )
  }
  async listProjectRooms(): Promise<{ rooms: ShadowProjectRoom[] }> {
    return this.request('/api/cloud/computers/rooms')
  }
  async listProjectTriggers(id: string): Promise<{ triggers: ShadowAgentTrigger[] }> {
    return this.request('/api/cloud/computers/' + this.cloudPart(id) + '/triggers')
  }
  async createProjectTrigger(id: string, data: ShadowTriggerInput): Promise<ShadowTriggerResult> {
    return this.request('/api/cloud/computers/' + this.cloudPart(id) + '/triggers', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }
  async changeProjectTrigger(
    id: string,
    triggerId: string,
    version: number,
    action: ShadowTriggerAction,
  ): Promise<ShadowTriggerResult | { removed: true }> {
    return this.request(
      '/api/cloud/computers/' + this.cloudPart(id) + '/triggers/' + this.cloudPart(triggerId),
      { method: 'POST', body: JSON.stringify({ version, action }) },
    )
  }
  async delegateProjectMessage(
    id: string,
    triggerId: string,
    messageId: string,
    text: string,
  ): Promise<ShadowTriggerReceipt> {
    return this.request(
      '/api/cloud/computers/' +
        this.cloudPart(id) +
        '/triggers/' +
        this.cloudPart(triggerId) +
        '/messages',
      { method: 'POST', body: JSON.stringify({ messageId, text }) },
    )
  }
  async enableProjectAgent(
    id: string,
    revision: number,
  ): Promise<{ hostingId: string; replayed: boolean }> {
    return this.request('/api/cloud/computers/' + this.cloudPart(id) + '/agent', {
      method: 'PUT',
      body: JSON.stringify({ revision }),
    })
  }
  async sendProjectTurn(
    id: string,
    input: ShadowAgentTurnInput,
  ): Promise<{ turn: ShadowAgentTurn; replayed: boolean }> {
    return this.request('/api/cloud/computers/' + this.cloudPart(id) + '/turns', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  }
  async listProjectTurns(id: string, before?: string): Promise<ShadowAgentHistory> {
    return this.request(
      '/api/cloud/computers/' +
        this.cloudPart(id) +
        '/turns' +
        (before ? '?before=' + this.cloudPart(before) : ''),
    )
  }
  async cancelProjectTurn(id: string, turnId: string): Promise<{ turn: ShadowAgentTurn }> {
    return this.request(
      '/api/cloud/computers/' + this.cloudPart(id) + '/turns/' + this.cloudPart(turnId) + '/cancel',
      { method: 'POST', body: '{}' },
    )
  }
  async controlComputerAgent(
    id: string,
    input: ShadowComputerAction & { action: 'start' | 'stop' | 'wake' | 'sleep' | 'resize' },
  ): Promise<{ id: string; generation: number; action: typeof input.action }> {
    return this.request('/api/cloud/computers/' + this.cloudPart(id) + '/agent/actions', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  }
}
