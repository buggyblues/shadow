import { attachmentBody } from './attachments'
import { AccountTransport, base, part, search } from './transport'
import {
  type CanvasPresenceInput,
  canvasPresenceRequest,
  parseCanvasPresenceResponse,
} from '../canvas-presence'
import {
  type ShadowProjectMember,
  type ShadowProjectChannel,
  type ShadowProjectChannels,
  type ShadowProjectEmoji,
  type ShadowProjectChannelMessage,
  type ShadowProjectMessageInput,
  type ShadowProjectAttachmentInput,
  type ShadowProjectMessageQuery,
  type ShadowProjectMessagePage,
  type ShadowServicePage,
  type ShadowProjectDirectory,
  type ShadowProjectQuery,
  type ShadowStudioProject,
  type ShadowStudioTemplate,
  type ShadowStudioSkill,
  type ShadowStudioPackage,
  type ShadowProjectAgentState,
  type ShadowProjectPreferences,
  type ShadowProjectPoll,
  type ShadowProjectCapabilities,
  type ShadowProjectVoice,
} from './types'

const query = (name: string, value?: string | null) =>
  value ? '?' + name + '=' + encodeURIComponent(value) : ''
const services = base + 'project-services'
const project = (id: string) => services + '/' + part(id)
const channels = (id: string) => project(id) + '/channels'
const channel = (id: string, channelId: string) => channels(id) + '/' + part(channelId)
const messages = (id: string, channelId: string) => channel(id, channelId) + '/messages'
const channelMessage = (id: string, channelId: string, messageId: string) =>
  messages(id, channelId) + '/' + part(messageId)
export class ProjectsMethods extends AccountTransport {
  listProjectServices(after?: string | null, options: ShadowProjectQuery = {}) {
    const params = new URLSearchParams()
    if (after) params.set('after', after)
    if (options.q) params.set('q', options.q)
    if (options.selected) params.set('selected', options.selected)
    if (options.limit !== undefined) params.set('limit', String(options.limit))
    return this.request<ShadowProjectDirectory>(services + search(params), {
      signal: options.signal,
    })
  }
  associateComputer(projectId: string, computerId: string | null) {
    return this.api<{ computerId: string | null }>(project(projectId) + '/computer', 'PUT', {
      computerId,
    })
  }
  listProjectMembers(
    projectId: string,
    options: { after?: string | null; limit?: number; signal?: AbortSignal } = {},
  ) {
    const params = new URLSearchParams()
    if (options.after) params.set('after', options.after)
    if (options.limit !== undefined) params.set('limit', String(options.limit))
    return this.request<ShadowServicePage<ShadowProjectMember>>(
      project(projectId) + '/members' + search(params),
      { signal: options.signal },
    )
  }
  projectCapabilities(projectId: string, signal?: AbortSignal) {
    return this.api<ShadowProjectCapabilities>(
      project(projectId) + '/capabilities',
      'GET',
      undefined,
      signal,
    )
  }
  projectPreferences(projectId: string, signal?: AbortSignal) {
    return this.api<ShadowProjectPreferences>(
      project(projectId) + '/preferences',
      'GET',
      undefined,
      signal,
    )
  }
  readAllProjectChannels(projectId: string, signal?: AbortSignal) {
    return this.api<{ changed: number }>(channels(projectId) + '/read-all', 'PUT', {}, signal)
  }
  muteProjectChannel(
    projectId: string,
    channelId: string,
    input: { enabled: boolean },
    signal?: AbortSignal,
  ) {
    return this.api<{ enabled: boolean }>(
      channel(projectId, channelId) + '/mute',
      'PUT',
      input,
      signal,
    )
  }
  bookmarkProjectMessage(
    projectId: string,
    channelId: string,
    messageId: string,
    input: { enabled: boolean },
    signal?: AbortSignal,
  ) {
    return this.api<{ enabled: boolean }>(
      channelMessage(projectId, channelId, messageId) + '/bookmark',
      'PUT',
      input,
      signal,
    )
  }
  projectReactors(
    projectId: string,
    channelId: string,
    messageId: string,
    emoji: string,
    signal?: AbortSignal,
  ) {
    return this.api<{ items: { userId: string; name: string }[] }>(
      channelMessage(projectId, channelId, messageId) + '/reactions/' + part(emoji),
      'GET',
      undefined,
      signal,
    )
  }
  createProjectPoll(
    projectId: string,
    channelId: string,
    input: {
      clientId: string
      question: string
      answers: string[]
      multiple: boolean
      replyToId?: string
    },
    signal?: AbortSignal,
  ) {
    return this.api<ShadowProjectChannelMessage>(
      channel(projectId, channelId) + '/polls',
      'POST',
      input,
      signal,
    )
  }
  projectPoll(projectId: string, channelId: string, messageId: string, signal?: AbortSignal) {
    return this.api<ShadowProjectPoll>(
      channelMessage(projectId, channelId, messageId) + '/poll',
      'GET',
      undefined,
      signal,
    )
  }
  updateProjectPoll(
    projectId: string,
    channelId: string,
    messageId: string,
    input: { choices: number[] } | { close: true },
    signal?: AbortSignal,
  ) {
    return this.api<ShadowProjectPoll>(
      channelMessage(projectId, channelId, messageId) + '/poll',
      'PUT',
      input,
      signal,
    )
  }
  projectVoice(projectId: string, channelId: string, signal?: AbortSignal) {
    return this.api<ShadowProjectVoice>(
      channel(projectId, channelId) + '/voice',
      'POST',
      {},
      signal,
    )
  }
  projectTranscript(
    projectId: string,
    channelId: string,
    messageId: string,
    attachmentId: string,
    signal?: AbortSignal,
  ) {
    return this.api<{ text: string }>(
      channelMessage(projectId, channelId, messageId) +
        '/attachments/' +
        part(attachmentId) +
        '/transcript',
      'POST',
      {},
      signal,
    )
  }
  projectInteraction(
    projectId: string,
    channelId: string,
    messageId: string,
    signal?: AbortSignal,
  ) {
    return this.api<{ action: number | null }>(
      channelMessage(projectId, channelId, messageId) + '/interactive-state',
      'GET',
      undefined,
      signal,
    )
  }
  submitProjectInteraction(
    projectId: string,
    channelId: string,
    messageId: string,
    input: { action: number; revision: number },
    signal?: AbortSignal,
  ) {
    return this.api<{ action: number | null }>(
      channelMessage(projectId, channelId, messageId) + '/interactive-state',
      'POST',
      input,
      signal,
    )
  }
  projectAgentState(projectId: string, channelId: string, messageId: string, signal?: AbortSignal) {
    return this.api<ShadowProjectAgentState>(
      channelMessage(projectId, channelId, messageId) + '/agent',
      'GET',
      undefined,
      signal,
    )
  }
  startProjectAgent(projectId: string, channelId: string, messageId: string, signal?: AbortSignal) {
    return this.api<ShadowProjectAgentState>(
      channelMessage(projectId, channelId, messageId) + '/agent',
      'POST',
      {},
      signal,
    )
  }
  listProjectChannels(projectId: string, signal?: AbortSignal) {
    return this.request<ShadowProjectChannels>(channels(projectId), { signal })
  }
  createProjectChannel(
    projectId: string,
    input: { name: string; topic?: string | null },
    signal?: AbortSignal,
  ) {
    return this.api<ShadowProjectChannel>(channels(projectId), 'POST', input, signal)
  }
  updateProjectChannel(
    projectId: string,
    channelId: string,
    input: { name?: string; topic?: string | null },
    signal?: AbortSignal,
  ) {
    return this.api<ShadowProjectChannel>(channel(projectId, channelId), 'PATCH', input, signal)
  }
  archiveProjectChannel(projectId: string, channelId: string, signal?: AbortSignal) {
    return this.api<{ archived: true }>(channel(projectId, channelId), 'DELETE', undefined, signal)
  }
  projectChannelMessages(
    projectId: string,
    channelId: string,
    options: ShadowProjectMessageQuery = {},
  ) {
    const params = new URLSearchParams()
    for (const key of ['before', 'after', 'around'] as const) {
      const value = options[key]
      if (value) params.set(key, value)
    }
    if (params.size > 1) throw TypeError('Choose one of before, after or around')
    const query = options.q?.trim()
    if (options.q !== undefined && (!query || query.length > 128 || query.includes('\0')))
      throw TypeError('Project message search requires 1 to 128 characters')
    const filters = [query, options.pinned, options.thread].filter(Boolean).length
    if (filters > 1 || (filters && options.around))
      throw TypeError('Choose one of q, pinned or thread and omit around')
    if (query) params.set('q', query)
    if (options.pinned) params.set('pinned', 'true')
    if (options.thread) params.set('thread', options.thread)
    return this.request<ShadowProjectMessagePage>(messages(projectId, channelId) + search(params), {
      signal: options.signal,
    })
  }
  sendProjectChannelMessage(
    projectId: string,
    channelId: string,
    input: ShadowProjectMessageInput,
    signal?: AbortSignal,
  ) {
    return this.api<ShadowProjectChannelMessage>(
      messages(projectId, channelId),
      'POST',
      input,
      signal,
    )
  }
  sendProjectChannelAttachment(
    projectId: string,
    channelId: string,
    input: ShadowProjectAttachmentInput,
    file: File,
    signal?: AbortSignal,
  ) {
    const body = attachmentBody(input, file)
    return this.request<ShadowProjectChannelMessage>(
      messages(projectId, channelId) + '/attachments',
      {
        method: 'POST',
        body,
        signal,
      },
    )
  }
  downloadProjectChannelAttachment(
    projectId: string,
    channelId: string,
    messageId: string,
    attachmentId: string,
    signal?: AbortSignal,
  ) {
    return this.requestRaw(
      channelMessage(projectId, channelId, messageId) + '/attachments/' + part(attachmentId),
      { signal },
    )
  }
  pinProjectChannelMessage(
    projectId: string,
    channelId: string,
    messageId: string,
    signal?: AbortSignal,
  ) {
    return this.api<ShadowProjectChannelMessage>(
      channelMessage(projectId, channelId, messageId) + '/pin',
      'PUT',
      undefined,
      signal,
    )
  }
  unpinProjectChannelMessage(
    projectId: string,
    channelId: string,
    messageId: string,
    signal?: AbortSignal,
  ) {
    return this.api<ShadowProjectChannelMessage>(
      channelMessage(projectId, channelId, messageId) + '/pin',
      'DELETE',
      undefined,
      signal,
    )
  }
  editProjectChannelMessage(
    projectId: string,
    channelId: string,
    messageId: string,
    input: { content: string; revision: number },
    signal?: AbortSignal,
  ) {
    return this.api<ShadowProjectChannelMessage>(
      channelMessage(projectId, channelId, messageId),
      'PATCH',
      input,
      signal,
    )
  }
  deleteProjectChannelMessage(
    projectId: string,
    channelId: string,
    messageId: string,
    signal?: AbortSignal,
  ) {
    return this.api<ShadowProjectChannelMessage>(
      channelMessage(projectId, channelId, messageId),
      'DELETE',
      undefined,
      signal,
    )
  }
  addProjectChannelReaction(
    projectId: string,
    channelId: string,
    messageId: string,
    emoji: ShadowProjectEmoji,
    signal?: AbortSignal,
  ) {
    return this.api<ShadowProjectChannelMessage>(
      channelMessage(projectId, channelId, messageId) + '/reactions/' + part(emoji),
      'PUT',
      undefined,
      signal,
    )
  }
  removeProjectChannelReaction(
    projectId: string,
    channelId: string,
    messageId: string,
    emoji: ShadowProjectEmoji,
    signal?: AbortSignal,
  ) {
    return this.api<ShadowProjectChannelMessage>(
      channelMessage(projectId, channelId, messageId) + '/reactions/' + part(emoji),
      'DELETE',
      undefined,
      signal,
    )
  }
  readProjectChannelMessages(
    projectId: string,
    channelId: string,
    through: string,
    signal?: AbortSignal,
  ) {
    return this.api<{ changed: number }>(
      channel(projectId, channelId) + '/read',
      'PUT',
      {
        through,
      },
      signal,
    )
  }
  listStudioProjects() {
    return this.api<ShadowStudioProject[]>(base + 'studio/projects')
  }
  createStudioProject(input: {
    name: string
    clientId: string
    spaceId?: string
    config?: Record<string, unknown>
  }) {
    return this.api<ShadowStudioProject>(base + 'studio/projects', 'POST', input)
  }
  templates() {
    return this.api<{ items: ShadowStudioTemplate[]; defaultTemplateId: string }>(
      base + 'studio/project-templates',
    )
  }
  catalog() {
    return this.api<{ items: ShadowStudioPackage[] }>(base + 'workbench/catalog')
  }
  projectSkills(projectId: string) {
    return this.api<{ items: ShadowStudioSkill[] }>(
      base + 'studio/projects/' + part(projectId) + '/kernel/skills',
    )
  }
  async exchangeCanvasPresence(shareId: string, input: CanvasPresenceInput, signal?: AbortSignal) {
    const { path, body } = canvasPresenceRequest(shareId, input)
    return parseCanvasPresenceResponse(await this.request(path, { method: 'POST', body, signal }))
  }
}
