import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { serve } from '@hono/node-server'
import { ShadowPlatformClient } from '@shadowob/sdk'
import { Hono } from 'hono'
import { expect, it, vi } from 'vitest'
import { SafeHttpClient } from '../src/infrastructure/safe-http-client'
import { createAgentRuntimeHandler } from '../src/modules/agents/routes/agent-runtime.handler'
import { createProjectServicesHandler } from '../src/modules/projects/routes/project-services.handler'
import { harnessCatalog } from '../src/lib/harness-contract'
import { workspaceClient } from '../src/lib/workspace-objects'
import { accountFixture } from './fixtures/account-site'
import { projectServicesView, referenceViews } from './fixtures/project-access'
import { installProjectMessageFeatures, projectStorageTables } from './fixtures/project-channels'
import { livePrompt, runProjectWorker } from './fixtures/project-worker'

const origin = 'https://hub.localhost'
type Site = Awaited<ReturnType<typeof accountFixture>>

// Exercise actual SDK serialization, session cookies and Hono middleware. A cookie
// jar belongs to exactly one client and never leaves this fixture.
async function member(site: Site, name: string, origin: string) {
  let cookie = ''
  const client = new ShadowPlatformClient(origin, async (input, init) => {
    const request = new Request(input, init)
    expect(new URL(request.url).origin).toBe(origin)
    expect(request.headers.has('authorization')).toBe(false)
    if (cookie) request.headers.set('cookie', cookie)
    const response = await site.app.fetch(request)
    const setCookie = response.headers.get('set-cookie')
    if (setCookie) cookie = setCookie.split(';')[0]!
    return response
  })
  const { user } = await client.signUp({
    name,
    email: randomUUID() + '@test.example',
    password: randomUUID(),
  })
  return { client, id: user.id, cookie }
}

async function openProject(base = origin) {
  const site = await accountFixture(base, [
    'channels',
    'messages',
    'reactions',
    ...projectStorageTables,
    'project_computers',
    'cloud_computers',
    'cloud_studio_hostings',
    'cloud_harness_leases',
    'cloud_agent_turns',
    'cloud_hosting_revisions',
    'cloud_harness_nodes',
    'cloud_access_nodes',
    'cloud_compute_allocations',
    'cloud_workstations',
    'cloud_computer_drives',
    'cloud_hosting_operations',
  ])
  try {
    await installProjectMessageFeatures(site.client)
    const turns = await readFile(
      new URL('../src/db/migrations/0157_project_turn_updates.sql', import.meta.url),
      'utf8',
    )
    for (const statement of turns.split('--> statement-breakpoint'))
      await site.client.unsafe(statement)
    site.app.route('/api/v1/project-services', createProjectServicesHandler(site.db))
    const owner = await member(site, 'Owner', base)
    const viewer = await member(site, 'Viewer', base)
    await site.client.unsafe(
      'CREATE TABLE platform_spaces(id text PRIMARY KEY,owner_id text,payload jsonb);' +
        'CREATE TABLE platform_memberships(space_id text,user_id text,role text);' +
        'CREATE TABLE studio_projects(id text PRIMARY KEY,name text,owner_id text,space_id text,status text,updated_at bigint);' +
        'CREATE TABLE studio_canvas_pages(project_id text,id text);' +
        'CREATE TABLE studio_reference_placements(project_id text,page_id text,id text);' +
        projectServicesView +
        referenceViews,
    )
    const project = 'Design:01'
    await site.client`INSERT INTO platform_spaces VALUES ('team',${owner.id},'{}')`
    await site.client`INSERT INTO platform_memberships VALUES ('team',${viewer.id},'viewer')`
    await site.client`INSERT INTO studio_projects VALUES (${project},'Design',${owner.id},'team','active',1)`
    return { site, project, owner, viewer }
  } catch (error) {
    await site.close()
    throw error
  }
}

it('isolates channel receipts, notification watermarks and current project access across two signed-in SDK clients', async () => {
  const { site, project, owner, viewer } = await openProject()
  try {
    const room = await owner.client.createProjectChannel(project, { name: '素材' })
    const channels = () => viewer.client.listProjectChannels(project)
    const unread = async () => (await channels()).items.find((c) => c.id === room.id)?.unread
    const badge = () => viewer.client.listNotifications(undefined, { limit: 0 })
    const send = (content: string, mention = false) =>
      owner.client.sendProjectChannelMessage(project, room.id, {
        clientId: randomUUID(),
        content,
        ...(mention && { mentionUserIds: [viewer.id] }),
      })
    expect(await channels()).toMatchObject({ defaultChannelId: 'general', canManage: false })
    const ordinary = await send('Unfiltered discussion')
    expect(await unread()).toBe(1)
    expect(await badge()).toEqual({ unreadCount: 0, items: [], watermark: null, nextCursor: null })
    const mentioned = await send('100%_草图', true)
    expect(mentioned.mentions).toEqual([{ userId: viewer.id, name: 'Viewer' }])
    const page = await viewer.client.listNotifications(null, { unreadOnly: true })
    expect(page.items).toHaveLength(1)
    expect(page.items[0]).toMatchObject({
      source: 'project',
      kind: 'project.mention',
      read: false,
      target: { type: 'project', projectId: project, channelId: room.id, messageId: mentioned.id },
    })
    expect(page.items[0]!.id).not.toBe(mentioned.id)
    expect(page.watermark).toBeTruthy()
    await expect(owner.client.readNotifications(page.watermark!)).rejects.toMatchObject({
      status: 400,
    })
    expect(await viewer.client.readProjectChannelMessages(project, room.id, mentioned.id)).toEqual({
      changed: 2,
    })
    expect(await unread()).toBe(0)
    expect(await badge()).toMatchObject({ unreadCount: 1 })
    const later = await send('Newer notification', true)
    expect(await viewer.client.readNotifications(page.watermark!)).toEqual({
      updated: 1,
      unreadCount: 1,
    })
    expect(await viewer.client.readNotifications(page.watermark!)).toEqual({
      updated: 0,
      unreadCount: 1,
    })
    const newest = await viewer.client.listNotifications(null, { unreadOnly: true })
    expect(newest.items.map((item) => item.target)).toMatchObject([{ messageId: later.id }])
    expect(await viewer.client.readNotification(newest.items[0]!.id)).toEqual({
      updated: 1,
      unreadCount: 0,
    })
    expect(await unread()).toBe(1)
    expect(
      (await viewer.client.projectChannelMessages(project, room.id, { q: '%_草' })).items.map(
        (x) => x.id,
      ),
    ).toEqual([mentioned.id])
    await expect(
      viewer.client.pinProjectChannelMessage(project, room.id, ordinary.id),
    ).rejects.toMatchObject({ status: 403 })
    await owner.client.pinProjectChannelMessage(project, room.id, ordinary.id)
    expect(
      (await viewer.client.projectChannelMessages(project, room.id, { pinned: true })).items.map(
        (x) => x.id,
      ),
    ).toEqual([ordinary.id])
    const reply = await viewer.client.sendProjectChannelMessage(project, room.id, {
      clientId: randomUUID(),
      content: '已处理',
      replyToId: ordinary.id,
      mentionUserIds: [owner.id],
    })
    const chain = await owner.client.projectChannelMessages(project, room.id, { thread: reply.id })
    expect(chain.items.map((x) => x.id)).toEqual([ordinary.id, reply.id])
    expect((await owner.client.listNotifications()).items.map((item) => item.kind)).toEqual([
      'project.reply',
    ])
    await site.client`DELETE FROM platform_memberships WHERE user_id=${viewer.id}`
    await expect(channels()).rejects.toMatchObject({ status: 404 })
    expect((await viewer.client.listNotifications()).items).toEqual([])
    await expect(viewer.client.readNotification(page.items[0]!.id)).rejects.toMatchObject({
      status: 404,
    })
    expect((await owner.client.listNotifications()).items).toEqual([])
  } finally {
    await site.close()
  }
}, 30000)

it.runIf(process.env.SHADOW_TEST_RUSTFS === '1')(
  'round-trips binary attachments between two SDK sessions through private storage and revokes download access',
  async () => {
    const rust = workspaceClient()
    const bucket = 'channel-sdk-test-' + randomUUID()
    await rust.makeBucket(bucket)
    try {
      vi.stubEnv('SHADOW_WORKSPACE_BUCKET', bucket)
      const { site, project, owner, viewer } = await openProject()
      try {
        const channel = 'general'
        vi.stubEnv('VOICE_TRANSCRIPT_PROVIDER', 'custom')
        vi.stubEnv('VOICE_TRANSCRIPT_ENABLED', 'true')
        const command = process.env.SHADOW_TEST_ASR_COMMAND
        const audio = command
          ? new Uint8Array(await readFile(process.env.SHADOW_TEST_ASR_AUDIO!))
          : 'voice'
        const expected = command ? process.env.SHADOW_TEST_ASR_EXPECT : 'voice note'
        let requests = 0
        const token = randomUUID()
        const provider = serve({
          hostname: '127.0.0.1',
          port: 0,
          fetch: async (req) => {
            if (
              req.method !== 'POST' ||
              new URL(req.url).pathname !== '/v1/audio/transcriptions' ||
              req.headers.get('authorization') !== 'Bearer ' + token
            )
              return new Response(null, { status: 403 })
            requests++
            const form = await req.formData()
            const file = form.get('file')
            if (!(file instanceof File) || form.get('model') !== 'whisper-1')
              return new Response(null, { status: 400 })
            const input = Buffer.from(await file.arrayBuffer())
            if (!input.equals(Buffer.from(audio))) return new Response(null, { status: 422 })
            if (!command) return Response.json({ text: 'voice note' })
            const text = await new Promise<string>((resolve, reject) => {
              const child = execFile(
                command,
                [],
                { encoding: 'utf8', timeout: 20000 },
                (err, out) => (err ? reject(err) : resolve(out.trim())),
              )
              child.stdin?.end(input)
            })
            return Response.json({ text })
          },
        })
        await once(provider, 'listening')
        const address = provider.address()
        if (!address || typeof address === 'string') throw Error('Missing ASR fixture port')
        const base = 'http://127.0.0.1:' + address.port + '/v1'
        vi.stubEnv('VOICE_TRANSCRIPT_BASE_URL', base)
        vi.stubEnv('VOICE_TRANSCRIPT_MODEL', 'whisper-1')
        vi.stubEnv('VOICE_TRANSCRIPT_API_KEY', token)
        // Only this disposable loopback endpoint is reachable in the test. Use
        // the real HTTP transport, multipart encoding and response parser.
        const target = vi
          .spyOn(SafeHttpClient.prototype, 'assertSafeUrl')
          .mockImplementation(async (url) => {
            if (url !== base + '/audio/transcriptions') throw Error('Unexpected test endpoint')
            return new URL(url)
          })
        try {
          const note = await owner.client.sendProjectChannelAttachment(
            project,
            channel,
            { clientId: randomUUID() },
            new File([audio], 'voice-recording.webm', { type: 'audio/webm' }),
          )
          const transcript = () =>
            viewer.client.projectTranscript(project, channel, note.id, note.attachments[0]!.id)
          expect(await transcript()).toEqual({ text: expected })
          expect(await transcript()).toEqual({ text: expected })
          expect(requests).toBe(1)
          await owner.client.deleteProjectChannelMessage(project, channel, note.id)
          await expect(transcript()).rejects.toMatchObject({ status: 404 })
        } finally {
          target.mockRestore()
          await new Promise<void>((resolve) => provider.close(() => resolve()))
        }
        const bytes = new Uint8Array([0, 255, 128, 13, 10, 42])
        const file = new File([bytes], '草图 + 试色.bin', { type: 'application/octet-stream' })
        const payload = { clientId: randomUUID(), mentionUserIds: [viewer.id] }
        const post = () =>
          owner.client.sendProjectChannelAttachment(project, channel, payload, file)
        const message = await post()
        expect(message.attachments).toMatchObject([
          { filename: file.name, contentType: file.type, size: bytes.byteLength },
        ])
        expect((await post()).id).toBe(message.id)
        const hits = await viewer.client.projectChannelMessages(project, channel, { q: '草图 +' })
        expect(hits.items.map((item) => item.id)).toEqual([message.id])
        const attachment = hits.items[0]!.attachments[0]!
        const download = () =>
          viewer.client.downloadProjectChannelAttachment(
            project,
            channel,
            message.id,
            attachment.id,
          )
        const fileResponse = await download()
        expect(fileResponse.headers.get('content-type')).toBe('application/octet-stream')
        expect(fileResponse.headers.get('content-disposition')).toContain(
          encodeURIComponent(file.name),
        )
        expect(fileResponse.headers.get('content-length')).toBe(String(bytes.length))
        expect(fileResponse.headers.get('cache-control')).toContain('no-store')
        expect(new Uint8Array(await fileResponse.arrayBuffer())).toEqual(bytes)
        await owner.client.deleteProjectChannelMessage(project, channel, message.id)
        await expect(download()).rejects.toMatchObject({ status: 404 })
        expect((await viewer.client.listNotifications()).items).toEqual([])
      } finally {
        await site.close()
      }
    } finally {
      vi.unstubAllEnvs()
      for await (const item of rust.listObjectsV2(bucket, '', true))
        if (item.name) await rust.removeObject(bucket, item.name)
      await rust.removeBucket(bucket)
    }
  },
  30000,
)

it('shares native polls, isolates preferences and revokes live channel operations', async () => {
  const { site, project, owner, viewer } = await openProject()
  try {
    const a = owner.client,
      b = viewer.client,
      c = 'general'
    const room = await a.createProjectChannel(project, { name: 'second' })
    const input = { clientId: randomUUID(), question: 'Pick', answers: ['A', 'B'], multiple: false }
    const m = await a.createProjectPoll(project, c, input)
    expect((await a.createProjectPoll(project, c, input)).id).toBe(m.id)
    await b.updateProjectPoll(project, c, m.id, { choices: [1] })
    await expect(b.updateProjectPoll(project, c, m.id, { choices: [2, 1] })).rejects.toMatchObject({
      status: 400,
    })
    expect((await a.projectPoll(project, c, m.id)).options[0]).toMatchObject({
      count: 1,
      mine: false,
    })
    await b.updateProjectPoll(project, c, m.id, { choices: [2] })
    await b.addProjectChannelReaction(project, c, m.id, '👍')
    expect((await a.projectReactors(project, c, m.id, '👍')).items[0]?.userId).toBe(viewer.id)
    await b.bookmarkProjectMessage(project, c, m.id, { enabled: true })
    await b.muteProjectChannel(project, room.id, { enabled: true })
    expect((await b.projectPreferences(project)).bookmarks[0]?.id).toBe(m.id)
    expect(await a.projectPreferences(project)).toEqual({ muted: [], bookmarks: [] })
    await a.sendProjectChannelMessage(project, room.id, {
      content: 'hello',
      clientId: randomUUID(),
      mentionUserIds: [viewer.id],
    })
    expect((await b.listNotifications()).unreadCount).toBe(0)
    expect(await b.readAllProjectChannels(project)).toEqual({ changed: 2 })
    expect(await b.readAllProjectChannels(project)).toEqual({ changed: 0 })
    await expect(b.projectPoll(project, room.id, m.id)).rejects.toMatchObject({ status: 404 })
    await a.updateProjectPoll(project, c, m.id, { close: true })
    await expect(b.updateProjectPoll(project, c, m.id, { choices: [1] })).rejects.toMatchObject({
      status: 409,
    })
    const card = await a.sendProjectChannelMessage(project, c, {
      content: '\x60\x60\x60actions\nSend|hello\n\x60\x60\x60',
      clientId: randomUUID(),
    })
    expect(await b.projectInteraction(project, c, card.id)).toEqual({ action: null })
    await b.submitProjectInteraction(project, c, card.id, { action: 0, revision: 1 })
    await b.submitProjectInteraction(project, c, card.id, { action: 0, revision: 1 })
    expect(
      (await b.projectChannelMessages(project, c)).items.filter((v) => v.replyToId === card.id),
    ).toHaveLength(1)
    await expect(b.startProjectAgent(project, c, card.id)).rejects.toMatchObject({ status: 404 })
    expect((await a.projectCapabilities(project)).polls).toBe(true)
    await a.deleteProjectChannelMessage(project, c, m.id)
    expect((await b.projectPreferences(project)).bookmarks).toEqual([])
    await site.client`DELETE FROM platform_memberships`
    await expect(b.projectPreferences(project)).rejects.toMatchObject({ status: 404 })
    await expect(b.projectVoice(project, c)).rejects.toMatchObject({ status: 404 })
  } finally {
    await site.close()
  }
})

async function linkTestComputer({
  site,
  project,
  owner,
}: Pick<Awaited<ReturnType<typeof openProject>>, 'site' | 'project' | 'owner'>) {
  const computer = randomUUID(),
    workspace = randomUUID()
  for (const [k, v] of Object.entries({
    SHADOW_AGENT_RELEASE: 'v1',
    SHADOW_WORKSPACE_BUCKET: 'project-test-' + randomUUID(),
    SHADOW_HARNESS_RELEASES: JSON.stringify([
      {
        releaseId: 'v1',
        harnessId: 'ninoid-deepseek',
        harnessVersion: '0.3.0-rc.4',
        sdkVersion: '0.1.41',
        imageId: 'sha256:' + 'a'.repeat(64),
      },
    ]),
    SHADOW_SANDBOX_CODE_USERS: owner.id,
    SHADOW_SANDBOX_USERS: owner.id,
    SHADOW_HARNESS_USERS: owner.id,
  }))
    vi.stubEnv(k, v)
  await site.client`INSERT INTO sandbox_snapshots(workspace_id,user_id,name,revision,files) VALUES(${workspace},${owner.id},'Project',1,'[]')`
  await site.client`INSERT INTO cloud_computers(id,public_id,user_id,workspace_id,request_key,request_digest) VALUES(${computer},${'managed-' + computer},${owner.id},${workspace},${computer},${computer})`
  await site.client`INSERT INTO project_computers(project_key,user_id,computer_id) VALUES(${project},${owner.id},${computer})`
  return { computer, workspace }
}
it('queues a private project turn only once on the author’s linked computer', async () => {
  const { site, project, owner, viewer } = await openProject()
  try {
    await linkTestComputer({ site, project, owner })
    const client = owner.client
    expect((await client.projectCapabilities(project)).bot).toBe(true)
    const { id } = await client.sendProjectChannelMessage(project, 'general', {
      content: 'render a preview',
      clientId: randomUUID(),
    })
    for (let i = 0; i < 2; i++)
      expect((await client.startProjectAgent(project, 'general', id)).status).toBe('queued')
    expect(await site.client`SELECT id FROM cloud_agent_turns`).toHaveLength(1)
    await site.client`UPDATE cloud_agent_turns SET status='running',reply='partial' WHERE message_id=${id}`
    expect((await client.projectAgentState(project, 'general', id)).reply).toBe('partial')
    await expect(viewer.client.projectAgentState(project, 'general', id)).rejects.toMatchObject({
      status: 404,
    })
  } finally {
    vi.unstubAllEnvs()
    await site.close()
  }
})

// Optional browser contract test. The release under test is a self-contained
// Ninoid bundle. No other repository is required to build or run the API.
if (process.env.SHADOW_TEST_IM_BROWSER) {
  it(
    'exchanges messages and media between two first-party browser sessions',
    async () => {
      const { checkProjectBrowser } = await import('./fixtures/project-im-browser.mjs')
      const live = process.env.SHADOW_TEST_LIVE_MODEL === '1'
      const storage = live ? workspaceClient() : null
      const bucket = 'im-driver-' + randomUUID()
      if (storage) await storage.makeBucket(bucket)
      try {
        await checkProjectBrowser(
          openProject,
          process.env.SHADOW_TEST_IM_BROWSER,
          async (context: Parameters<typeof linkTestComputer>[0]) => {
            const { computer, workspace } = await linkTestComputer(context)
            if (!live) return
            const { site, owner } = context
            const release = {
              releaseId: 'v1',
              harnessId: 'ninoid-deepseek',
              harnessVersion: '0.3.0-rc.4',
              sdkVersion: '0.1.41',
              imageId: execFileSync(
                'docker',
                ['image', 'inspect', '--format', '{{.Id}}', process.env.SHADOW_TEST_NINOID!],
                { encoding: 'utf8' },
              ).trim(),
            }
            const catalog = JSON.stringify([release])
            for (const [key, value] of Object.entries({
              SHADOW_HARNESS_RELEASES: catalog,
              SHADOW_WORKSPACE_BUCKET: bucket,
              SHADOW_AGENT_NETWORK: 'shadow-ninoid-local',
              SHADOW_AGENT_ORIGIN: 'https://test.invalid',
              SHADOW_AGENT_MODEL: 'deepseek-v4-flash',
              SHADOW_AGENT_MODEL_KEY: 'fixture-model',
            }))
              vi.stubEnv(key, value)
            const files = [
              { name: 'dir/file', content: 'seed' },
              { name: 'obsolete', content: 'remove me' },
            ]
            await site.client`update sandbox_snapshots set files=${JSON.stringify(files)}::jsonb where workspace_id=${workspace}`
            const app = new Hono()
            app.route(
              '/api/v1/studio/projects',
              createAgentRuntimeHandler(site.db, harnessCatalog(catalog)),
            )
            return {
              prompt: livePrompt,
              run: () =>
                runProjectWorker({
                  db: site.db,
                  client: site.client,
                  owner: owner.id,
                  release,
                  id: computer,
                  app,
                  live,
                  turns: async () => ({
                    turns: await site.client`select status,reply,checkpoint from cloud_agent_turns`,
                  }),
                }),
            }
          },
        )
      } finally {
        vi.unstubAllEnvs()
        if (storage) {
          for await (const item of storage.listObjectsV2(bucket, '', true))
            if (item.name) await storage.removeObject(bucket, item.name)
          await storage.removeBucket(bucket)
        }
      }
    },
    process.env.SHADOW_TEST_LIVE_MODEL === '1' ? 210000 : 75000,
  )
}
