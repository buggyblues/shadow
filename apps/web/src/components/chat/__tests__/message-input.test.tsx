import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchApi } from '../../../lib/api'
import { MessageInput } from '../message-input'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}))
vi.mock('../../../lib/api', () => ({ fetchApi: vi.fn() }))
vi.mock('../../../lib/socket', () => ({
  getSocket: () => ({ connected: false, on: vi.fn(), off: vi.fn() }),
  sendTyping: vi.fn(),
}))
vi.mock('../../../lib/sounds', () => ({ playSendSound: vi.fn() }))
vi.mock('../../workspace', () => ({ WorkspaceFilePicker: () => null }))

describe('IM composer', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it.each([
    { threadId: undefined, endpoint: '/api/channels/lobby/messages' },
    { threadId: 'topic', endpoint: '/api/threads/topic/messages' },
  ])('sends replies through $endpoint without a socket', async ({ threadId, endpoint }) => {
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }))
    const user = userEvent.setup()
    const client = new QueryClient()
    const onMessageSent = vi.fn()
    const response = { id: 'reply', content: 'Hello' }
    vi.mocked(fetchApi).mockResolvedValue(response)
    const metadata = { copilotContext: { kind: 'space_app_copilot', appKey: 'board' } }
    render(
      <QueryClientProvider client={client}>
        <MessageInput
          channelId="lobby"
          threadId={threadId}
          placeholder="Reply to team"
          replyToId="parent"
          messageMetadata={metadata}
          onMessageSent={onMessageSent}
        />
      </QueryClientProvider>,
    )
    const composer = screen.getByPlaceholderText('Reply to team')
    await user.type(composer, 'Hello{Enter}')
    await waitFor(() => expect(onMessageSent).toHaveBeenCalledWith(response))
    expect(fetchApi).toHaveBeenCalledTimes(1)
    expect(fetchApi).toHaveBeenCalledWith(endpoint, {
      method: 'POST',
      body: JSON.stringify({ content: 'Hello', replyToId: 'parent', metadata }),
    })
  })
})
