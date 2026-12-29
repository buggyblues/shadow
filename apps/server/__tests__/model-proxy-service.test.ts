import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { signModelProxyToken } from '../src/lib/model-proxy-token'
import { ModelProxyService } from '../src/modules/compute/services/model-proxy.service'

describe('ModelProxyService', () => {
  const previousEnv: Record<string, string | undefined> = {}
  const ledgerService = {
    debit: vi.fn(),
    credit: vi.fn(),
    settleReservedMicros: vi.fn(),
  }
  const safeHttpClient = {
    fetch: vi.fn(),
  }
  const userDao = {
    findById: vi.fn(),
  }
  const oauthAppDao = {
    findAccessTokenByHash: vi.fn(),
    findById: vi.fn(),
  }
  const service = new ModelProxyService({
    ledgerService: ledgerService as never,
    userDao: userDao as never,
    userSessionDao: { isLive: vi.fn().mockResolvedValue(false) },
    oauthAppDao: oauthAppDao as never,
    safeHttpClient: safeHttpClient as never,
  })

  beforeEach(() => {
    vi.clearAllMocks()
    for (const key of [
      'JWT_SECRET',
      'DEEPSEEK_API_KEY',
      'DEEPSEEK_BASE_URL',
      'SHADOWOB_MODEL_PROXY_MODEL',
      'SHADOWOB_MODEL_PROXY_DEFAULT_MODEL',
      'SHADOWOB_MODEL_PROXY_UPSTREAM_API_KEY',
      'SHADOWOB_MODEL_PROXY_UPSTREAM_BASE_URL',
      'SHADOWOB_MODEL_PROXY_UPSTREAM_ANTHROPIC_API_KEY',
      'SHADOWOB_MODEL_PROXY_UPSTREAM_ANTHROPIC_BASE_URL',
      'SHADOWOB_MODEL_PROXY_SHRIMP_PER_CNY',
      'SHADOWOB_MODEL_PROXY_SHRIMP_MICROS_PER_COIN',
      'SHADOWOB_MODEL_PROXY_INPUT_CACHE_HIT_CNY_PER_MILLION',
      'SHADOWOB_MODEL_PROXY_INPUT_CACHE_MISS_CNY_PER_MILLION',
      'SHADOWOB_MODEL_PROXY_OUTPUT_CNY_PER_MILLION',
      'SHADOWOB_MODEL_PROXY_INPUT_CACHE_HIT_SHRIMP_PER_MILLION',
      'SHADOWOB_MODEL_PROXY_INPUT_CACHE_MISS_SHRIMP_PER_MILLION',
      'SHADOWOB_MODEL_PROXY_OUTPUT_SHRIMP_PER_MILLION',
      'SHADOWOB_MODEL_PROXY_BILLING_MODE',
      'SHADOWOB_MODEL_PROXY_TOKENS_PER_SHRIMP',
      'SHADOWOB_MODEL_PROXY_INPUT_TOKENS_PER_SHRIMP',
      'SHADOWOB_MODEL_PROXY_OUTPUT_TOKENS_PER_SHRIMP',
    ]) {
      previousEnv[key] = process.env[key]
    }
    process.env.JWT_SECRET = 'model-proxy-test-secret'
    process.env.SHADOWOB_MODEL_PROXY_MODEL = 'deepseek-v4-flash'
    process.env.SHADOWOB_MODEL_PROXY_UPSTREAM_API_KEY = 'official-upstream-key'
    process.env.SHADOWOB_MODEL_PROXY_UPSTREAM_BASE_URL = 'https://example.com/v1'
    process.env.SHADOWOB_MODEL_PROXY_SHRIMP_PER_CNY = '20'
    process.env.SHADOWOB_MODEL_PROXY_SHRIMP_MICROS_PER_COIN = '1000000'
    process.env.SHADOWOB_MODEL_PROXY_INPUT_CACHE_HIT_CNY_PER_MILLION = '0.02'
    process.env.SHADOWOB_MODEL_PROXY_INPUT_CACHE_MISS_CNY_PER_MILLION = '1'
    process.env.SHADOWOB_MODEL_PROXY_OUTPUT_CNY_PER_MILLION = '2'
    delete process.env.SHADOWOB_MODEL_PROXY_INPUT_CACHE_HIT_SHRIMP_PER_MILLION
    delete process.env.SHADOWOB_MODEL_PROXY_INPUT_CACHE_MISS_SHRIMP_PER_MILLION
    delete process.env.SHADOWOB_MODEL_PROXY_OUTPUT_SHRIMP_PER_MILLION
    delete process.env.SHADOWOB_MODEL_PROXY_BILLING_MODE
    delete process.env.SHADOWOB_MODEL_PROXY_TOKENS_PER_SHRIMP
    delete process.env.SHADOWOB_MODEL_PROXY_INPUT_TOKENS_PER_SHRIMP
    delete process.env.SHADOWOB_MODEL_PROXY_OUTPUT_TOKENS_PER_SHRIMP
    userDao.findById.mockResolvedValue({ id: 'user-1' })
    oauthAppDao.findAccessTokenByHash.mockResolvedValue(null)
    oauthAppDao.findById.mockResolvedValue(null)
    ledgerService.debit.mockResolvedValue(998)
    ledgerService.credit.mockResolvedValue(999)
    ledgerService.settleReservedMicros.mockResolvedValue({
      chargedAmount: 0,
      pendingMicros: 20_000,
      balanceAfter: 999,
    })
    safeHttpClient.fetch.mockImplementation(async (url, init) => fetch(url, init))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  it('exposes only the default public model alias', () => {
    process.env.SHADOWOB_MODEL_PROXY_MODEL = ''
    process.env.SHADOWOB_MODEL_PROXY_DEFAULT_MODEL = ''

    expect(service.modelsResponse().data).toEqual([
      {
        id: 'default',
        object: 'model',
        created: 0,
        owned_by: 'shadow-official',
      },
    ])
  })

  it('accepts a live OAuth access token for the official provider', async () => {
    const token = 'oat_shadow_clipper_access_token'
    oauthAppDao.findAccessTokenByHash.mockResolvedValue({
      appId: 'app-1',
      userId: 'user-1',
      expiresAt: new Date(Date.now() + 60_000),
    })
    oauthAppDao.findById.mockResolvedValue({
      id: 'app-1',
      clientId: 'shadow-clipper',
      isActive: true,
    })

    await expect(service.resolveIdentity(`Bearer ${token}`)).resolves.toEqual({
      userId: 'user-1',
      source: 'oauth_token',
    })
    expect(oauthAppDao.findAccessTokenByHash).toHaveBeenCalledWith(
      createHash('sha256').update(token).digest('hex'),
    )
  })

  it('rejects OAuth access tokens issued to third-party clients', async () => {
    const token = 'oat_third_party_access_token'
    oauthAppDao.findAccessTokenByHash.mockResolvedValue({
      appId: 'app-1',
      userId: 'user-1',
      expiresAt: new Date(Date.now() + 60_000),
    })
    oauthAppDao.findById.mockResolvedValue({
      id: 'app-1',
      clientId: 'third-party-client',
      isActive: true,
    })

    await expect(service.resolveIdentity(`Bearer ${token}`)).rejects.toMatchObject({
      code: 'MODEL_PROXY_UNAUTHORIZED',
      status: 401,
    })
  })

  it('returns OpenAI-compatible model detail for public and configured ids', () => {
    expect(service.modelResponse('default')).toMatchObject({
      id: 'default',
      object: 'model',
      owned_by: 'shadow-official',
    })
    expect(service.modelResponse('deepseek-v4-flash')).toMatchObject({
      id: 'deepseek-v4-flash',
      object: 'model',
      owned_by: 'shadow-official',
    })
  })

  it('rejects unavailable model detail ids', () => {
    expect(() => service.modelResponse('unknown-model')).toThrow('Model is not available')
  })

  it('exposes DeepSeek-compatible billing rates without provider secrets', () => {
    expect(service.billingResponse()).toMatchObject({
      enabled: true,
      currency: 'shrimp',
      model: 'default',
      models: ['default'],
      shrimpMicrosPerCoin: 1_000_000,
      shrimpPerCny: 20,
      inputCacheHitCnyPerMillionTokens: 0.02,
      inputCacheMissCnyPerMillionTokens: 1,
      outputCnyPerMillionTokens: 2,
      inputCacheHitShrimpPerMillionTokens: 0.4,
      inputCacheMissShrimpPerMillionTokens: 20,
      outputShrimpPerMillionTokens: 40,
    })
    expect(JSON.stringify(service.billingResponse())).not.toContain('official-upstream-key')
  })

  it('publishes only cache-aware prices per million tokens', () => {
    process.env.SHADOWOB_MODEL_PROXY_INPUT_TOKENS_PER_SHRIMP = '1000'
    process.env.SHADOWOB_MODEL_PROXY_OUTPUT_TOKENS_PER_SHRIMP = '500'

    expect(service.billingResponse()).not.toHaveProperty('inputTokensPerShrimp')
    expect(service.billingResponse()).not.toHaveProperty('outputTokensPerShrimp')
    expect(service.billingResponse()).toMatchObject({
      inputCacheHitShrimpPerMillionTokens: 0.4,
      inputCacheMissShrimpPerMillionTokens: 20,
      outputShrimpPerMillionTokens: 40,
    })
  })

  it('forwards chat completions through the official upstream key and bills actual usage', async () => {
    const token = signModelProxyToken({ userId: 'user-1', namespace: 'play-bmad' })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-test',
            object: 'chat.completion',
            choices: [{ message: { role: 'assistant', content: 'done' } }],
            usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }),
    )

    const identity = await service.resolveIdentity(`Bearer ${token}`)
    const response = await service.proxyChatCompletions(identity, {
      model: 'default',
      max_tokens: 500,
      messages: [{ role: 'user', content: 'hello' }],
    })

    expect(response.status).toBe(200)
    const fetchMock = vi.mocked(fetch)
    const [, init] = fetchMock.mock.calls[0]!
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://example.com/v1/chat/completions')
    expect(init?.headers).toMatchObject({
      Authorization: 'Bearer official-upstream-key',
    })
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: 'deepseek-v4-flash',
      messages: [{ role: 'user', content: 'hello' }],
    })
    expect(ledgerService.debit).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        amount: 1,
        type: 'purchase',
        referenceType: 'model_proxy',
        note: 'Official model usage reserve (deepseek-v4-flash)',
      }),
    )
    expect(ledgerService.settleReservedMicros).toHaveBeenCalledWith(
      'user-1',
      40_000,
      1,
      'model_proxy',
      expect.any(String),
      'model_proxy',
      'Official model usage (deepseek-v4-flash)',
    )
  })

  it('forwards Anthropic messages through the Anthropic upstream endpoint', async () => {
    process.env.SHADOWOB_MODEL_PROXY_UPSTREAM_ANTHROPIC_BASE_URL = 'https://example.com/anthropic'
    process.env.SHADOWOB_MODEL_PROXY_UPSTREAM_ANTHROPIC_API_KEY = 'official-anthropic-key'
    const token = signModelProxyToken({ userId: 'user-1', namespace: 'play-bmad' })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            id: 'msg-test',
            type: 'message',
            role: 'assistant',
            model: 'deepseek-v4-flash',
            content: [{ type: 'text', text: 'done' }],
            usage: { input_tokens: 1000, output_tokens: 500 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }),
    )

    const identity = await service.resolveIdentity(`Bearer ${token}`)
    const response = await service.proxyAnthropicMessages(identity, {
      model: 'default',
      max_tokens: 500,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    })

    expect(response.status).toBe(200)
    const fetchMock = vi.mocked(fetch)
    const [, init] = fetchMock.mock.calls[0]!
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://example.com/anthropic/v1/messages')
    expect(init?.headers).toMatchObject({
      Authorization: 'Bearer official-anthropic-key',
      'anthropic-version': '2023-06-01',
    })
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: 'deepseek-v4-flash',
      max_tokens: 500,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    })
    expect(ledgerService.settleReservedMicros).toHaveBeenCalledWith(
      'user-1',
      40_000,
      1,
      'model_proxy',
      expect.any(String),
      'model_proxy',
      'Official model usage (deepseek-v4-flash)',
    )
  })

  it('returns a recharge chat completion before calling upstream when balance is insufficient', async () => {
    const token = signModelProxyToken({ userId: 'user-1', namespace: 'play-bmad' })
    ledgerService.debit.mockRejectedValueOnce(
      Object.assign(new Error('Insufficient balance'), {
        status: 402,
        code: 'WALLET_INSUFFICIENT_BALANCE',
        requiredAmount: 2,
        balance: 0,
        shortfall: 2,
        nextAction: 'earn_or_recharge',
      }),
    )
    vi.stubGlobal('fetch', vi.fn())

    const identity = await service.resolveIdentity(`Bearer ${token}`)
    const response = await service.proxyChatCompletions(identity, {
      model: 'deepseek-v4-flash',
      max_tokens: 500,
      messages: [{ role: 'user', content: 'hello' }],
    })
    const body = (await response.json()) as {
      choices: Array<{ message: { content: string } }>
      shadow: { type: string; requiredAmount: number; balance: number; shortfall: number }
    }

    expect(response.status).toBe(200)
    expect(response.headers.get('X-Shadow-Recharge-Required')).toBe('true')
    expect(body.shadow).toMatchObject({
      type: 'wallet_recharge_required',
      requiredAmount: 2,
      balance: 0,
      shortfall: 2,
    })
    expect(body.choices[0]?.message.content).toContain('shadow:wallet-recharge')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('cannot switch the active tariff through retired ratio settings', async () => {
    process.env.SHADOWOB_MODEL_PROXY_BILLING_MODE = 'token_ratio'
    process.env.SHADOWOB_MODEL_PROXY_INPUT_TOKENS_PER_SHRIMP = '2000'
    process.env.SHADOWOB_MODEL_PROXY_OUTPUT_TOKENS_PER_SHRIMP = '1000'
    const token = signModelProxyToken({ userId: 'user-1', namespace: 'play-bmad' })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-test',
            object: 'chat.completion',
            choices: [{ message: { role: 'assistant', content: 'done' } }],
            usage: { prompt_tokens: 2000, completion_tokens: 1000, total_tokens: 3000 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }),
    )

    const identity = await service.resolveIdentity(`Bearer ${token}`)
    const response = await service.proxyChatCompletions(identity, {
      model: 'deepseek-v4-flash',
      max_tokens: 1000,
      messages: [{ role: 'user', content: 'x'.repeat(8000) }],
    })

    expect(response.status).toBe(200)
    expect(ledgerService.debit).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        amount: 1,
        type: 'purchase',
        referenceType: 'model_proxy',
        note: 'Official model usage reserve (deepseek-v4-flash)',
      }),
    )
    expect(ledgerService.settleReservedMicros).toHaveBeenCalledWith(
      'user-1',
      80_000,
      1,
      'model_proxy',
      expect.any(String),
      'model_proxy',
      'Official model usage (deepseek-v4-flash)',
    )
  })

  it('bills DeepSeek cache-hit input tokens at the official cached rate', async () => {
    const token = signModelProxyToken({ userId: 'user-1', namespace: 'play-bmad' })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-test',
            object: 'chat.completion',
            choices: [{ message: { role: 'assistant', content: 'done' } }],
            usage: {
              prompt_tokens: 1_000_000,
              prompt_cache_hit_tokens: 1_000_000,
              prompt_cache_miss_tokens: 0,
              completion_tokens: 0,
              total_tokens: 1_000_000,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }),
    )

    const identity = await service.resolveIdentity(`Bearer ${token}`)
    const response = await service.proxyChatCompletions(identity, {
      model: 'deepseek-v4-flash',
      max_tokens: 1,
      messages: [{ role: 'user', content: 'hello' }],
    })

    expect(response.status).toBe(200)
    expect(ledgerService.settleReservedMicros).toHaveBeenCalledWith(
      'user-1',
      400_000,
      1,
      'model_proxy',
      expect.any(String),
      'model_proxy',
      'Official model usage (deepseek-v4-flash)',
    )
  })

  it('settles streaming usage once when the client cancels early', async () => {
    const token = signModelProxyToken({ userId: 'user-1', namespace: 'play-bmad' })
    const encoder = new TextEncoder()
    let upstreamCancelCount = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    choices: [{ delta: { content: 'partial' } }],
                    usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
                  })}\n\n`,
                ),
              )
            },
            cancel() {
              upstreamCancelCount += 1
            },
          }),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        )
      }),
    )

    const identity = await service.resolveIdentity(`Bearer ${token}`)
    const response = await service.proxyChatCompletions(identity, {
      model: 'deepseek-v4-flash',
      stream: true,
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hello' }],
    })
    const reader = response.body?.getReader()
    expect(reader).toBeDefined()
    const first = await reader!.read()
    expect(new TextDecoder().decode(first.value)).toContain('partial')

    await reader!.cancel('done')
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(upstreamCancelCount).toBe(1)
    expect(ledgerService.settleReservedMicros).toHaveBeenCalledTimes(1)
  })

  it('hides upstream auth details and refunds reserve when the provider key is rejected', async () => {
    const token = signModelProxyToken({ userId: 'user-1', namespace: 'play-bmad' })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            error: {
              message: 'Authentication Fails, Your api key: ****72ea is invalid',
              code: 'invalid_request_error',
            },
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        )
      }),
    )

    const identity = await service.resolveIdentity(`Bearer ${token}`)
    const response = await service.proxyChatCompletions(identity, {
      model: 'deepseek-v4-flash',
      max_tokens: 500,
      messages: [{ role: 'user', content: 'hello' }],
    })
    const text = await response.text()

    expect(response.status).toBe(503)
    expect(text).toContain('MODEL_PROXY_PROVIDER_AUTH_FAILED')
    expect(text).not.toContain('72ea')
    expect(ledgerService.credit).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        amount: 1,
        type: 'refund',
        referenceType: 'model_proxy',
        note: 'Official model usage refund (deepseek-v4-flash)',
      }),
    )
  })

  it('does not expose upstream error bodies to chat clients', async () => {
    const token = signModelProxyToken({ userId: 'user-1', namespace: 'play-bmad' })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            error: {
              message: 'Provider quota exhausted for account official-prod',
              code: 'provider_quota_exceeded',
            },
          }),
          { status: 429, headers: { 'Content-Type': 'application/json' } },
        )
      }),
    )

    const identity = await service.resolveIdentity(`Bearer ${token}`)
    const response = await service.proxyChatCompletions(identity, {
      model: 'deepseek-v4-flash',
      max_tokens: 500,
      messages: [{ role: 'user', content: 'hello' }],
    })
    const text = await response.text()

    expect(response.status).toBe(503)
    expect(text).toContain('MODEL_PROXY_UPSTREAM_REJECTED')
    expect(text).toContain('Official model provider is busy')
    expect(text).not.toContain('official-prod')
    expect(text).not.toContain('provider_quota_exceeded')
    expect(ledgerService.credit).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        amount: 1,
        type: 'refund',
        referenceType: 'model_proxy',
        note: 'Official model usage refund (deepseek-v4-flash)',
      }),
    )
  })

  it('does not treat direct provider aliases as official upstream configuration', async () => {
    const token = signModelProxyToken({ userId: 'user-1', namespace: 'play-bmad' })
    process.env.SHADOWOB_MODEL_PROXY_UPSTREAM_API_KEY = ''
    process.env.SHADOWOB_MODEL_PROXY_UPSTREAM_BASE_URL = ''
    process.env.DEEPSEEK_API_KEY = 'test-direct-provider-key'
    process.env.DEEPSEEK_BASE_URL = 'https://deepseek.example/v1/'
    vi.stubGlobal('fetch', vi.fn())

    const identity = await service.resolveIdentity(`Bearer ${token}`)
    const response = await service.proxyChatCompletions(identity, {
      model: 'deepseek-v4-flash',
      messages: [{ role: 'user', content: 'hello' }],
      max_tokens: 8,
    })
    const body = (await response.json()) as { error: { code: string } }

    expect(response.status).toBe(503)
    expect(body.error.code).toBe('MODEL_PROXY_PROVIDER_UNCONFIGURED')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('requires the upstream base URL to come from environment configuration', async () => {
    const token = signModelProxyToken({ userId: 'user-1', namespace: 'play-bmad' })
    delete process.env.SHADOWOB_MODEL_PROXY_UPSTREAM_BASE_URL
    delete process.env.DEEPSEEK_BASE_URL
    delete process.env.OPENAI_COMPATIBLE_BASE_URL
    vi.stubGlobal('fetch', vi.fn())

    const identity = await service.resolveIdentity(`Bearer ${token}`)
    const response = await service.proxyChatCompletions(identity, {
      model: 'deepseek-v4-flash',
      messages: [{ role: 'user', content: 'hello' }],
    })
    const body = (await response.json()) as {
      error: { code: string }
    }

    expect(response.status).toBe(503)
    expect(body.error.code).toBe('MODEL_PROXY_PROVIDER_UNCONFIGURED')
    expect(ledgerService.debit).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })
})
