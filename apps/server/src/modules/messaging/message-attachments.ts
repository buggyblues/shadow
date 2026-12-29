import { MessageContext } from './message-context'

function isVoiceRecordingLike(attachment: {
  filename?: string
  contentType: string
  durationMs?: number | null
  waveformPeaks?: number[] | null
}) {
  return (
    attachment.contentType.startsWith('audio/') &&
    (typeof attachment.durationMs === 'number' ||
      Boolean(attachment.waveformPeaks?.length) ||
      /^voice[-_]\d+/i.test(attachment.filename ?? ''))
  )
}

export function inferAttachmentKind(attachment: {
  filename?: string
  contentType: string
  kind?: 'file' | 'image' | 'voice'
  durationMs?: number | null
  waveformPeaks?: number[] | null
}): 'file' | 'image' | 'voice' {
  if (attachment.kind === 'voice' || isVoiceRecordingLike(attachment)) return 'voice'
  if (attachment.kind === 'image' || attachment.contentType.startsWith('image/')) return 'image'
  return 'file'
}
export class MessageAttachments extends MessageContext {
  private async createWorkspaceNodeForAttachment(
    channelId: string,
    messageId: string,
    attachment: { filename: string; url: string; contentType: string; size: number },
  ): Promise<string | null> {
    try {
      if (!this.deps.workspaceService) return null
      const channel = await this.deps.channelDao.findById(channelId)
      if (!channel) return null
      if (channel.kind === 'dm' || !channel.serverId) return null
      const workspace = await this.deps.workspaceService.getOrCreateForServer(channel.serverId)
      const access =
        channel.isPrivate === true
          ? { scope: 'channel', serverId: channel.serverId, channelId }
          : { scope: 'server', serverId: channel.serverId }
      const node = await this.deps.workspaceService.createFile(workspace.id, {
        parentId: null,
        name: attachment.filename,
        mime: attachment.contentType,
        sizeBytes: attachment.size,
        contentRef: attachment.url,
        previewUrl: attachment.url,
        metadata: {
          source: 'channel_message_attachment',
          channelId,
          messageId,
          access,
        },
      })
      return node?.id ?? null
    } catch (err) {
      this.deps.logger?.warn?.(
        { err, channelId, messageId, filename: attachment.filename },
        'Failed to associate channel attachment with workspace',
      )
      return null
    }
  }

  async createAttachmentForMessage(
    messageId: string,
    channelId: string,
    attachment: {
      filename: string
      url: string
      contentType: string
      size: number
      kind?: 'file' | 'image' | 'voice'
      durationMs?: number | null
      audioCodec?: string | null
      audioContainer?: string | null
      waveformPeaks?: number[] | null
      waveformVersion?: number | null
    },
  ) {
    const workspaceNodeId = await this.createWorkspaceNodeForAttachment(
      channelId,
      messageId,
      attachment,
    )
    const created = await this.deps.messageDao.createAttachment({
      messageId,
      filename: attachment.filename,
      url: attachment.url,
      contentType: attachment.contentType,
      size: attachment.size,
      kind: inferAttachmentKind(attachment),
      durationMs: attachment.durationMs,
      audioCodec: attachment.audioCodec,
      audioContainer: attachment.audioContainer,
      waveformPeaks: attachment.waveformPeaks,
      waveformVersion: attachment.waveformVersion,
      workspaceNodeId,
    })
    if (!created) {
      throw Object.assign(new Error('Failed to create attachment'), { status: 500 })
    }
    return created
  }
}
