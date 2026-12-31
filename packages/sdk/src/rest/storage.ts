import type {
  ShadowAttachment,
  ShadowMediaVariant,
  ShadowMessage,
  ShadowSignedMediaUrl,
} from '../types'
import { MessagingMethods } from './messaging'

function contentDispositionFilename(header: string | null): string | null {
  if (!header) return null
  const utf8Match = /filename\*=UTF-8''([^;]+)/i.exec(header)
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim())
    } catch {
      return utf8Match[1].trim()
    }
  }
  const quotedMatch = /filename="([^"]+)"/i.exec(header)
  if (quotedMatch?.[1]) return quotedMatch[1]
  const bareMatch = /filename=([^;]+)/i.exec(header)
  return bareMatch?.[1]?.trim() ?? null
}

export class StorageMethods extends MessagingMethods {
  // ── Media ─────────────────────────────────────────────────────────────

  async uploadMedia(
    file: Blob | ArrayBuffer,
    filename: string,
    contentType: string,
    messageId?:
      | string
      | {
          messageId?: string
          kind?: 'file' | 'image' | 'voice'
          durationMs?: number
          waveformPeaks?: number[]
          transcriptText?: string
          transcriptLanguage?: string
          transcriptSource?: 'client' | 'runtime'
        },
  ): Promise<{
    url: string
    key: string
    size: number
    kind?: 'file' | 'image' | 'voice'
    durationMs?: number | null
    waveformPeaks?: number[] | null
  }> {
    const formData = new FormData()
    const blob = file instanceof Blob ? file : new Blob([file], { type: contentType })
    formData.append('file', blob, filename)
    if (typeof messageId === 'string') {
      formData.append('messageId', messageId)
    } else if (messageId) {
      if (messageId.messageId) formData.append('messageId', messageId.messageId)
      if (messageId.kind) formData.append('kind', messageId.kind)
      if (typeof messageId.durationMs === 'number') {
        formData.append('durationMs', String(messageId.durationMs))
      }
      if (messageId.waveformPeaks) {
        formData.append('waveformPeaks', JSON.stringify(messageId.waveformPeaks))
      }
      if (messageId.transcriptText) formData.append('transcriptText', messageId.transcriptText)
      if (messageId.transcriptLanguage) {
        formData.append('transcriptLanguage', messageId.transcriptLanguage)
      }
      if (messageId.transcriptSource)
        formData.append('transcriptSource', messageId.transcriptSource)
    }

    const url = `${this.baseUrl}/api/media/upload`
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
      },
      body: formData,
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`Shadow API POST /api/media/upload failed (${res.status}): ${body}`)
    }
    return res.json() as Promise<{
      url: string
      key: string
      size: number
      kind?: 'file' | 'image' | 'voice'
      durationMs?: number | null
      waveformPeaks?: number[] | null
    }>
  }

  async sendVoiceMessage(
    channelId: string,
    file: Blob | ArrayBuffer,
    filename: string,
    contentType: string,
    opts: {
      durationMs: number
      threadId?: string
      replyToId?: string
      waveformPeaks?: number[]
      transcriptText?: string
      transcriptLanguage?: string
      transcriptSource?: 'client' | 'runtime'
    },
  ): Promise<ShadowMessage> {
    const message = await this.sendMessage(channelId, '\u200B', {
      threadId: opts.threadId,
      replyToId: opts.replyToId,
    })
    await this.uploadMedia(file, filename, contentType, {
      messageId: message.id,
      kind: 'voice',
      durationMs: opts.durationMs,
      waveformPeaks: opts.waveformPeaks,
      transcriptText: opts.transcriptText,
      transcriptLanguage: opts.transcriptLanguage,
      transcriptSource: opts.transcriptSource,
    })
    return this.getMessage(message.id)
  }

  async markVoicePlayed(
    attachmentId: string,
    input?: { positionMs?: number; completed?: boolean },
  ): Promise<{
    ok: true
    playback: { played: boolean; completed: boolean; lastPositionMs: number }
  }> {
    return this.request(`/api/attachments/${attachmentId}/voice-playback`, {
      method: 'PUT',
      body: JSON.stringify(input ?? {}),
    })
  }

  async requestVoiceTranscript(
    attachmentId: string,
    input?: { language?: string | null },
  ): Promise<{ ok: true; transcript: NonNullable<ShadowAttachment['transcript']> }> {
    return this.request(`/api/attachments/${attachmentId}/transcript`, {
      method: 'POST',
      body: JSON.stringify({
        mode: 'server',
        ...(input?.language ? { language: input.language } : {}),
      }),
    })
  }

  async updateVoiceTranscript(
    attachmentId: string,
    input: { text: string; language?: string | null; source?: 'client' | 'runtime' },
  ): Promise<{ ok: true; transcript: NonNullable<ShadowAttachment['transcript']> }> {
    return this.request(`/api/attachments/${attachmentId}/transcript`, {
      method: 'PUT',
      body: JSON.stringify(input),
    })
  }

  async resolveAttachmentMediaUrl(
    attachmentId: string,
    options?: { disposition?: 'inline' | 'attachment'; variant?: ShadowMediaVariant },
  ): Promise<ShadowSignedMediaUrl> {
    const params = new URLSearchParams()
    params.set('disposition', options?.disposition ?? 'inline')
    if (options?.variant) params.set('variant', options.variant)
    return this.request<ShadowSignedMediaUrl>(
      `/api/attachments/${attachmentId}/media-url?${params}`,
    )
  }

  async resolveWorkspaceMediaUrl(
    serverId: string,
    fileId: string,
    options?: { disposition?: 'inline' | 'attachment'; contentRef?: string },
  ): Promise<ShadowSignedMediaUrl> {
    const params = new URLSearchParams()
    params.set('disposition', options?.disposition ?? 'inline')
    if (options?.contentRef) params.set('contentRef', options.contentRef)
    return this.request<ShadowSignedMediaUrl>(
      `/api/servers/${serverId}/workspace/files/${fileId}/media-url?${params}`,
    )
  }

  /**
   * Download a file from a URL and upload it to the Shadow media service.
   * Supports local filesystem paths, file:// URLs, tilde paths, and HTTP(S) URLs.
   */
  async uploadMediaFromUrl(
    mediaUrl: string,
    messageId?:
      | string
      | {
          messageId?: string
          kind?: 'file' | 'image' | 'voice'
          durationMs?: number
          waveformPeaks?: number[]
          transcriptText?: string
          transcriptLanguage?: string
          transcriptSource?: 'client' | 'runtime'
        },
  ): Promise<{ url: string; key: string; size: number }> {
    // Dynamic imports for Node.js fs/path/os
    // @ts-ignore - Dynamic import types may not resolve in Alpine Docker builds
    const { readFile } = await import('node:fs/promises')
    // @ts-ignore
    const { basename } = await import('node:path')
    // @ts-ignore
    const { homedir } = await import('node:os')

    // Strip MEDIA: prefix used by agent tools to tag media paths
    let normalizedUrl = mediaUrl.replace(/^\s*MEDIA\s*:\s*/i, '')

    // Handle file:// URLs
    if (normalizedUrl.startsWith('file://')) {
      normalizedUrl = normalizedUrl.replace(/^file:\/\//, '')
    }

    // Expand tilde paths
    if (normalizedUrl.startsWith('~')) {
      normalizedUrl = normalizedUrl.replace(/^~/, homedir())
    }

    if (this.isShadowPrivateMediaUrl(normalizedUrl)) {
      const downloaded = await this.downloadFile(normalizedUrl)
      return this.uploadMedia(
        downloaded.buffer,
        downloaded.filename,
        downloaded.contentType,
        messageId,
      )
    }

    // Resolve relative paths
    if (
      !normalizedUrl.startsWith('/') &&
      !normalizedUrl.startsWith('http://') &&
      !normalizedUrl.startsWith('https://') &&
      !normalizedUrl.startsWith('//')
    ) {
      // @ts-ignore - Dynamic import types may not resolve in Alpine Docker builds
      const { existsSync } = await import('node:fs')
      // @ts-ignore
      const { resolve } = await import('node:path')

      const cwd = (globalThis as Record<string, unknown>).process
        ? ((globalThis as Record<string, unknown>).process as { cwd: () => string }).cwd()
        : '/'
      const roots = [cwd]
      let resolved = false
      for (const root of roots) {
        const candidate = resolve(root, normalizedUrl)
        if (existsSync(candidate)) {
          normalizedUrl = candidate
          resolved = true
          break
        }
      }
      if (!resolved) {
        normalizedUrl = resolve(cwd, normalizedUrl)
      }
    }

    if (normalizedUrl.startsWith('/') && !normalizedUrl.startsWith('//')) {
      // Local filesystem path
      const fileBuffer = await readFile(normalizedUrl)
      const bytes = new Uint8Array(fileBuffer)
      const filename: string = basename(normalizedUrl)
      const ext = filename.split('.').pop()?.toLowerCase() ?? ''
      const mimeMap: Record<string, string> = {
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        png: 'image/png',
        gif: 'image/gif',
        webp: 'image/webp',
        svg: 'image/svg+xml',
        mp4: 'video/mp4',
        webm: 'video/webm',
        mp3: 'audio/mpeg',
        wav: 'audio/wav',
        ogg: 'audio/ogg',
        pdf: 'application/pdf',
        txt: 'text/plain',
        csv: 'text/csv',
        json: 'application/json',
        html: 'text/html',
        xml: 'application/xml',
        zip: 'application/zip',
      }
      const contentType = mimeMap[ext] ?? 'application/octet-stream'
      return this.uploadMedia(
        new Blob([bytes], { type: contentType }),
        filename,
        contentType,
        messageId,
      )
    }

    // HTTP/HTTPS URL
    const res = await fetch(normalizedUrl)
    if (!res.ok) {
      throw new Error(`Failed to download media from ${normalizedUrl}: ${res.status}`)
    }
    const blob = await res.blob()
    const urlPath = new URL(normalizedUrl).pathname
    const filename = urlPath.split('/').pop() ?? 'file'
    const contentType = blob.type || 'application/octet-stream'
    return this.uploadMedia(blob, filename, contentType, messageId)
  }

  async downloadFile(
    fileUrl: string,
  ): Promise<{ buffer: ArrayBuffer; contentType: string; filename: string }> {
    const headers: Record<string, string> = {}
    const fullUrl = fileUrl.startsWith('/') ? `${this.baseUrl}${fileUrl}` : fileUrl
    if (new URL(fullUrl).origin === new URL(this.baseUrl).origin) {
      headers.Authorization = `Bearer ${this.token}`
    }
    const res = await fetch(fullUrl, { headers, redirect: 'follow' })
    if (!res.ok) {
      throw new Error(`Failed to download file from ${fullUrl}: ${res.status}`)
    }
    const buffer = await res.arrayBuffer()
    const contentType = res.headers.get('content-type') ?? 'application/octet-stream'
    const urlPath = new URL(fullUrl).pathname
    const filename =
      contentDispositionFilename(res.headers.get('content-disposition')) ??
      decodeURIComponent(urlPath.split('/').pop() ?? 'file')
    return { buffer, contentType, filename }
  }

  // ── Workspace ─────────────────────────────────────────────────────────

  async getWorkspace(serverId: string): Promise<Record<string, unknown>> {
    return this.request(`/api/servers/${serverId}/workspace`)
  }

  async updateWorkspace(
    serverId: string,
    data: { name?: string; description?: string | null },
  ): Promise<Record<string, unknown>> {
    return this.request(`/api/servers/${serverId}/workspace`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    })
  }

  async getWorkspaceTree(serverId: string): Promise<Record<string, unknown>> {
    return this.request(`/api/servers/${serverId}/workspace/tree`)
  }

  async getWorkspaceStats(serverId: string): Promise<Record<string, unknown>> {
    return this.request(`/api/servers/${serverId}/workspace/stats`)
  }

  async getWorkspaceChildren(
    serverId: string,
    parentId?: string | null,
  ): Promise<Record<string, unknown>[]> {
    const params = new URLSearchParams()
    if (parentId !== undefined && parentId !== null) params.set('parentId', parentId)
    const qs = params.toString()
    return this.request(`/api/servers/${serverId}/workspace/children${qs ? `?${qs}` : ''}`)
  }

  async batchWorkspaceChildren(
    serverId: string,
    parentIds: (string | null)[],
  ): Promise<Record<string, Record<string, unknown>[]>> {
    return this.request(`/api/servers/${serverId}/workspace/children/batch`, {
      method: 'POST',
      body: JSON.stringify({ parentIds }),
    })
  }

  async createWorkspaceFolder(
    serverId: string,
    data: { parentId?: string | null; name: string },
  ): Promise<Record<string, unknown>> {
    return this.request(`/api/servers/${serverId}/workspace/folders`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async updateWorkspaceFolder(
    serverId: string,
    folderId: string,
    data: { name?: string; parentId?: string | null; pos?: number },
  ): Promise<Record<string, unknown>> {
    return this.request(`/api/servers/${serverId}/workspace/folders/${folderId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    })
  }

  async deleteWorkspaceFolder(serverId: string, folderId: string): Promise<{ success: boolean }> {
    return this.request(`/api/servers/${serverId}/workspace/folders/${folderId}`, {
      method: 'DELETE',
    })
  }

  async searchWorkspaceFolders(
    serverId: string,
    query: { searchText?: string; limit?: number },
  ): Promise<Record<string, unknown>[]> {
    const params = new URLSearchParams()
    if (query.searchText) params.set('searchText', query.searchText)
    if (query.limit) params.set('limit', String(query.limit))
    return this.request(`/api/servers/${serverId}/workspace/folders/search?${params}`)
  }

  async createWorkspaceFile(
    serverId: string,
    data: {
      parentId?: string | null
      name: string
      ext?: string | null
      mime?: string | null
      sizeBytes?: number | null
      contentRef?: string | null
      previewUrl?: string | null
      metadata?: Record<string, unknown> | null
    },
  ): Promise<Record<string, unknown>> {
    return this.request(`/api/servers/${serverId}/workspace/files`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async searchWorkspaceFiles(
    serverId: string,
    query: {
      parentId?: string
      searchText?: string
      ext?: string
      limit?: number
      offset?: number
    },
  ): Promise<Record<string, unknown>[]> {
    const params = new URLSearchParams()
    if (query.parentId) params.set('parentId', query.parentId)
    if (query.searchText) params.set('searchText', query.searchText)
    if (query.ext) params.set('ext', query.ext)
    if (query.limit) params.set('limit', String(query.limit))
    if (query.offset) params.set('offset', String(query.offset))
    return this.request(`/api/servers/${serverId}/workspace/files/search?${params}`)
  }

  async getWorkspaceFile(serverId: string, fileId: string): Promise<Record<string, unknown>> {
    return this.request(`/api/servers/${serverId}/workspace/files/${fileId}`)
  }

  async downloadWorkspaceFile(
    serverId: string,
    fileId: string,
    options?: { disposition?: 'inline' | 'attachment'; contentRef?: string },
  ): Promise<{ buffer: ArrayBuffer; contentType: string; filename: string }> {
    const signed = await this.resolveWorkspaceMediaUrl(serverId, fileId, {
      disposition: options?.disposition ?? 'attachment',
      contentRef: options?.contentRef,
    })
    return this.downloadFile(signed.url)
  }

  async updateWorkspaceFile(
    serverId: string,
    fileId: string,
    data: {
      name?: string
      parentId?: string | null
      pos?: number
      ext?: string | null
      mime?: string | null
      sizeBytes?: number | null
      contentRef?: string | null
      previewUrl?: string | null
      metadata?: Record<string, unknown> | null
    },
  ): Promise<Record<string, unknown>> {
    return this.request(`/api/servers/${serverId}/workspace/files/${fileId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    })
  }

  async deleteWorkspaceFile(serverId: string, fileId: string): Promise<{ success: boolean }> {
    return this.request(`/api/servers/${serverId}/workspace/files/${fileId}`, { method: 'DELETE' })
  }

  async cloneWorkspaceFile(serverId: string, fileId: string): Promise<Record<string, unknown>> {
    return this.request(`/api/servers/${serverId}/workspace/files/${fileId}/clone`, {
      method: 'POST',
    })
  }

  async pasteWorkspaceNodes(
    serverId: string,
    data: {
      sourceWorkspaceId: string
      targetParentId?: string | null
      nodeIds: string[]
      mode: 'copy' | 'cut'
    },
  ): Promise<Record<string, unknown>> {
    return this.request(`/api/servers/${serverId}/workspace/nodes/paste`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async executeWorkspaceCommands(
    serverId: string,
    commands: Record<string, unknown>[],
  ): Promise<Record<string, unknown>[]> {
    return this.request(`/api/servers/${serverId}/workspace/commands`, {
      method: 'POST',
      body: JSON.stringify({ commands }),
    })
  }

  async uploadWorkspaceFile(
    serverId: string,
    file: Blob,
    filename: string,
    parentId?: string,
  ): Promise<Record<string, unknown>> {
    const formData = new FormData()
    formData.append('file', file, filename)
    if (parentId) formData.append('parentId', parentId)

    const res = await this.requestRaw(`/api/servers/${serverId}/workspace/upload`, {
      method: 'POST',
      body: formData,
    })
    return res.json() as Promise<Record<string, unknown>>
  }

  async downloadWorkspace(serverId: string): Promise<ArrayBuffer> {
    const res = await this.requestRaw(`/api/servers/${serverId}/workspace/download`)
    return res.arrayBuffer()
  }

  async downloadWorkspaceFolder(serverId: string, folderId: string): Promise<ArrayBuffer> {
    const res = await this.requestRaw(
      `/api/servers/${serverId}/workspace/folders/${folderId}/download`,
    )
    return res.arrayBuffer()
  }
}
