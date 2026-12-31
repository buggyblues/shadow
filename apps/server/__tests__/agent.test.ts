/**
 * Agent API Tests
 *
 * Tests for agent CRUD and token generation:
 * 1. Create agent with name/description
 * 2. List user's agents
 * 3. Get agent details
 * 4. Generate agent token
 * 5. Delete agent
 * 6. Agent token works with standard auth
 */
import { describe, expect, it, vi } from 'vitest'
import { signAccessToken, signAgentToken, verifyToken } from '../src/lib/jwt'
import { BotService } from '../src/modules/agents/services/bot.service'

// ─── Mock factories ────────────────────────────────────────────

function createMockAgentDao(overrides = {}) {
  const dao = {
    provision: vi.fn(async (work: (tx: object) => unknown) => work({})),
    assertNotRented: vi.fn(),
    edit: vi.fn(async (id: string, edit: (tx: object, agent: unknown) => unknown) =>
      edit({}, await dao.findById(id)),
    ),
    findById: vi.fn(),
    findByIds: vi.fn(),
    findByOwnerId: vi.fn(),
    findByUserId: vi.fn(),
    findByUserIds: vi.fn(),
    credentialActive: vi.fn(),
    rotateCredential: vi.fn(),
    findAll: vi.fn(),
    create: vi.fn(),
    updateStatus: vi.fn(),
    updateHeartbeat: vi.fn(),
    updateConfig: vi.fn(),
    delete: vi.fn(),
    deleteByUserIdAndId: vi.fn(),
    createBotUser: vi.fn(),
    ...overrides,
  }
  return dao
}

function createMockUserDao(overrides = {}) {
  return {
    deleteBot: vi.fn(),
    contactProfiles: vi.fn().mockResolvedValue([]),
    findById: vi.fn(),
    findByIds: vi.fn(),
    findByEmail: vi.fn(),
    findByUsername: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateStatus: vi.fn(),
    findAll: vi.fn(),
    delete: vi.fn(),
    ...overrides,
  }
}

function createMockLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    fatal: vi.fn(),
    trace: vi.fn(),
    child: vi.fn().mockReturnThis(),
    level: 'info',
  }
}

// ═══════════════════════════════════════════════════════════════
// 1. JWT AGENT TOKEN
// ═══════════════════════════════════════════════════════════════

describe('Agent Token (JWT)', () => {
  it('should sign and verify an agent token', () => {
    const payload = {
      userId: 'bot-user-123',
      email: 'agent-testbot@shadowob.bot',
      username: 'agent-testbot',
    }

    const token = signAgentToken(payload)
    expect(typeof token).toBe('string')
    expect(token.split('.')).toHaveLength(3)

    const decoded = verifyToken(token)
    expect(decoded.userId).toBe('bot-user-123')
    expect(decoded.email).toBe('agent-testbot@shadowob.bot')
    expect(decoded.username).toBe('agent-testbot')
  })

  it('agent token should be verifiable by the same verifyToken', () => {
    const payload = {
      userId: 'bot-456',
      email: 'agent-helper@shadowob.bot',
      username: 'agent-helper',
    }

    const agentToken = signAgentToken(payload)
    const userToken = signAccessToken(payload)

    // Both should be verifiable
    const decodedAgent = verifyToken(agentToken)
    const decodedUser = verifyToken(userToken)

    expect(decodedAgent.userId).toBe(decodedUser.userId)
    expect(decodedAgent.username).toBe(decodedUser.username)
  })
})

// ═══════════════════════════════════════════════════════════════
// 2. AGENT SERVICE
// ═══════════════════════════════════════════════════════════════

describe('BotService', () => {
  describe('batch lookup', () => {
    it('loads Agent and identity records in two batched queries while preserving input order', async () => {
      const agentDao = createMockAgentDao({
        findByIds: vi.fn().mockResolvedValue([
          {
            id: 'agent-2',
            userId: 'bot-2',
            ownerId: 'owner-1',
            status: 'stopped',
            lastHeartbeat: null,
          },
          {
            id: 'agent-1',
            userId: 'bot-1',
            ownerId: 'owner-1',
            status: 'stopped',
            lastHeartbeat: null,
          },
        ]),
      })
      const userDao = createMockUserDao({
        contactProfiles: vi.fn().mockResolvedValue([
          { id: 'bot-1', displayName: 'One' },
          { id: 'bot-2', displayName: 'Two' },
          { id: 'owner-1', displayName: 'Owner' },
        ]),
      })
      const service = new BotService({
        agentDao: agentDao as any,
        userDao: userDao as any,
        logger: createMockLogger() as any,
      })

      const result = await service.getByIds(['agent-1', 'agent-2', 'agent-1'])

      expect(result.map((agent) => agent.id)).toEqual(['agent-1', 'agent-2'])
      expect(result[0]?.botUser?.displayName).toBe('One')
      expect(result[1]?.owner?.displayName).toBe('Owner')
      expect(agentDao.findByIds).toHaveBeenCalledOnce()
      expect(userDao.contactProfiles).toHaveBeenCalledOnce()
    })
  })

  describe('heartbeat', () => {
    it('does not reactivate an explicitly stopped Bot', async () => {
      const agentDao = createMockAgentDao({
        findById: vi.fn().mockResolvedValue({
          id: 'agent-stopped',
          userId: 'bot-user',
          ownerId: 'owner-1',
          status: 'stopped',
        }),
      })
      const service = new BotService({
        agentDao: agentDao as any,
        userDao: createMockUserDao() as any,
        logger: createMockLogger() as any,
      })

      await expect(service.heartbeat('agent-stopped', 'bot-user')).rejects.toMatchObject({
        message: 'Bot is stopped',
        status: 409,
        code: 'bot_stopped',
      })
      expect(agentDao.updateHeartbeat).not.toHaveBeenCalled()
    })
  })

  describe('create', () => {
    it('should create an agent with bot user', async () => {
      const botUser = {
        id: 'bot-user-1',
        email: 'agent-my-bot@shadowob.bot',
        username: 'agent-my-bot',
        displayName: 'My Bot',
        avatarUrl: null,
        isBot: true,
      }
      const agent = {
        id: 'agent-1',
        userId: 'bot-user-1',
        kernelType: 'openclaw',
        config: { description: 'A test bot' },
        ownerId: 'owner-1',
        status: 'stopped',
      }

      const agentDao = createMockAgentDao({
        createBotUser: vi.fn().mockResolvedValue(botUser),
        create: vi.fn().mockResolvedValue(agent),
      })
      const userDao = createMockUserDao()
      const logger = createMockLogger()

      const service = new BotService({
        agentDao: agentDao as any,
        userDao: userDao as any,
        logger: logger as any,
      })

      const result = await service.create({
        name: 'My Bot',
        username: 'my-bot',
        description: 'A test bot',
        kernelType: 'openclaw',
        config: {},
        ownerId: 'owner-1',
      })

      expect(result.id).toBe('agent-1')
      expect(result.botUser.displayName).toBe('My Bot')
      expect(agentDao.createBotUser).toHaveBeenCalledWith(
        {
          username: 'my-bot',
          displayName: 'My Bot',
        },
        {},
      )
      expect(agentDao.create).toHaveBeenCalledWith(
        {
          userId: 'bot-user-1',
          kernelType: 'openclaw',
          config: { description: 'A test bot', botMode: 'private', allowedServerIds: [] },
          ownerId: 'owner-1',
          status: 'running',
        },
        {},
      )
    })

    it('should persist explicit Bot access mode and server whitelist', async () => {
      const botUser = {
        id: 'bot-user-shareable',
        email: 'agent-shareable@shadowob.bot',
        username: 'agent-shareable',
        displayName: 'Shareable Bot',
        avatarUrl: null,
        isBot: true,
      }
      const agent = {
        id: 'agent-shareable',
        userId: botUser.id,
        kernelType: 'openclaw',
        config: { botMode: 'shareable', allowedServerIds: ['server-1'] },
        ownerId: 'owner-1',
        status: 'stopped',
      }

      const agentDao = createMockAgentDao({
        createBotUser: vi.fn().mockResolvedValue(botUser),
        create: vi.fn().mockResolvedValue(agent),
      })
      const service = new BotService({
        agentDao: agentDao as any,
        userDao: createMockUserDao() as any,
        logger: createMockLogger() as any,
      })

      await service.create({
        name: 'Shareable Bot',
        username: 'shareable-bot',
        kernelType: 'openclaw',
        config: {},
        botMode: 'shareable',
        allowedServerIds: ['server-1', 'server-1', ' '],
        ownerId: 'owner-1',
      })

      expect(agentDao.create).toHaveBeenCalledWith(
        {
          userId: botUser.id,
          kernelType: 'openclaw',
          config: { botMode: 'shareable', allowedServerIds: ['server-1'] },
          ownerId: 'owner-1',
          status: 'running',
        },
        {},
      )
    })

    it('should update avatar if provided', async () => {
      const botUser = {
        id: 'bot-user-2',
        email: 'agent-avatar-bot@shadowob.bot',
        username: 'agent-avatar-bot',
        displayName: 'Avatar Bot',
        avatarUrl: 'https://shadowob.com/avatar.png',
        isBot: true,
      }
      const agent = {
        id: 'agent-2',
        userId: 'bot-user-2',
        kernelType: 'openclaw',
        config: {},
        ownerId: 'owner-1',
        status: 'stopped',
      }

      const agentDao = createMockAgentDao({
        createBotUser: vi.fn().mockResolvedValue(botUser),
        create: vi.fn().mockResolvedValue(agent),
      })
      const userDao = createMockUserDao({
        update: vi.fn().mockResolvedValue({
          ...botUser,
          avatarUrl: 'https://shadowob.com/avatar.png',
        }),
      })
      const logger = createMockLogger()

      const service = new BotService({
        agentDao: agentDao as any,
        userDao: userDao as any,
        logger: logger as any,
      })

      const result = await service.create({
        name: 'Avatar Bot',
        username: 'avatar-bot',
        avatarUrl: 'https://shadowob.com/avatar.png',
        kernelType: 'openclaw',
        config: {},
        ownerId: 'owner-1',
      })

      expect(agentDao.createBotUser).toHaveBeenCalledWith(
        expect.objectContaining({ avatarUrl: 'https://shadowob.com/avatar.png' }),
        {},
      )
      expect(userDao.update).not.toHaveBeenCalled()
      expect(result.botUser.avatarUrl).toBe('https://shadowob.com/avatar.png')
    })

    it('should throw 409 when username is already taken', async () => {
      const dbError = Object.assign(
        new Error('duplicate key value violates unique constraint "users_username_unique"'),
        { code: '23505' },
      )
      const agentDao = createMockAgentDao({
        createBotUser: vi.fn().mockRejectedValue(dbError),
      })
      const userDao = createMockUserDao()
      const logger = createMockLogger()

      const service = new BotService({
        agentDao: agentDao as any,
        userDao: userDao as any,
        logger: logger as any,
      })

      await expect(
        service.create({
          name: 'Duplicate Bot',
          username: 'existing-user',
          kernelType: 'openclaw',
          config: {},
          ownerId: 'owner-1',
        }),
      ).rejects.toMatchObject({
        message: 'Username already taken',
        status: 409,
      })
    })

    it('should throw 409 when username conflict detected via error message', async () => {
      const dbError = new Error(
        'duplicate key value violates unique constraint "users_username_unique"',
      )
      const agentDao = createMockAgentDao({
        createBotUser: vi.fn().mockRejectedValue(dbError),
      })
      const userDao = createMockUserDao()
      const logger = createMockLogger()

      const service = new BotService({
        agentDao: agentDao as any,
        userDao: userDao as any,
        logger: logger as any,
      })

      await expect(
        service.create({
          name: 'Duplicate Bot',
          username: 'existing-user',
          kernelType: 'openclaw',
          config: {},
          ownerId: 'owner-1',
        }),
      ).rejects.toMatchObject({
        message: 'Username already taken',
        status: 409,
      })
    })
  })

  describe('getById', () => {
    it('should return agent with bot user', async () => {
      const agent = {
        id: 'agent-1',
        userId: 'bot-user-1',
        kernelType: 'openclaw',
        config: {},
        ownerId: 'owner-1',
        status: 'stopped',
      }
      const botUser = {
        id: 'bot-user-1',
        username: 'agent-test',
        displayName: 'Test Agent',
      }

      const agentDao = createMockAgentDao({
        findById: vi.fn().mockResolvedValue(agent),
      })
      const userDao = createMockUserDao({
        contactProfiles: vi.fn().mockResolvedValue([botUser]),
      })
      const logger = createMockLogger()

      const service = new BotService({
        agentDao: agentDao as any,
        userDao: userDao as any,
        logger: logger as any,
      })

      const result = await service.getById('agent-1')
      expect(result).not.toBeNull()
      expect(result!.botUser).toEqual(botUser)
    })

    it('should return null for non-existent agent', async () => {
      const agentDao = createMockAgentDao({
        findById: vi.fn().mockResolvedValue(null),
      })
      const userDao = createMockUserDao()
      const logger = createMockLogger()

      const service = new BotService({
        agentDao: agentDao as any,
        userDao: userDao as any,
        logger: logger as any,
      })

      const result = await service.getById('nonexistent')
      expect(result).toBeNull()
    })
  })

  describe('slash commands', () => {
    it('should normalize and persist slash command registry updates', async () => {
      const agent = {
        id: 'agent-1',
        userId: 'bot-user-1',
        kernelType: 'openclaw',
        config: { existing: true },
        ownerId: 'owner-1',
        status: 'running',
      }
      const agentDao = createMockAgentDao({
        findById: vi.fn().mockResolvedValue(agent),
        updateConfig: vi.fn().mockResolvedValue(agent),
      })
      const service = new BotService({
        agentDao: agentDao as any,
        userDao: createMockUserDao() as any,
        logger: createMockLogger() as any,
      })

      const commands = await service.updateSlashCommands('agent-1', 'bot-user-1', [
        {
          name: '/audit',
          description: ' Run a complete audit ',
          aliases: ['/a', 'audit', 'bad alias!'],
          packId: 'seomachine-bot',
          sourcePath: '/agent-packs/seomachine/commands/audit/SKILL.md',
          interaction: {
            kind: 'form',
            prompt: 'Fill details',
            fields: [{ id: 'url', label: 'URL', kind: 'text', required: true }],
            responsePrompt: 'Run audit after submit.',
          },
        },
        { name: 'audit', description: 'duplicate' },
        { name: '1bad' },
      ])

      expect(commands).toEqual([
        {
          name: 'audit',
          description: 'Run a complete audit',
          aliases: ['a'],
          packId: 'seomachine-bot',
          sourcePath: '/agent-packs/seomachine/commands/audit/SKILL.md',
          interaction: {
            kind: 'form',
            prompt: 'Fill details',
            fields: [{ id: 'url', label: 'URL', kind: 'text', required: true }],
            responsePrompt: 'Run audit after submit.',
          },
        },
      ])
      expect(agentDao.updateConfig).toHaveBeenCalledWith(
        'agent-1',
        expect.objectContaining({
          existing: true,
          slashCommands: commands,
          slashCommandsUpdatedAt: expect.any(String),
        }),
        expect.any(Object),
      )
    })

    it('should allow owner or bot user to read slash commands', async () => {
      const agent = {
        id: 'agent-1',
        userId: 'bot-user-1',
        kernelType: 'openclaw',
        config: {
          slashCommands: [{ name: '/research', description: 'Research a topic' }],
        },
        ownerId: 'owner-1',
        status: 'running',
      }
      const agentDao = createMockAgentDao({
        findById: vi.fn().mockResolvedValue(agent),
      })
      const service = new BotService({
        agentDao: agentDao as any,
        userDao: createMockUserDao() as any,
        logger: createMockLogger() as any,
      })

      await expect(service.getSlashCommands('agent-1', 'owner-1')).resolves.toEqual([
        { name: 'research', description: 'Research a topic' },
      ])
      await expect(service.getSlashCommands('agent-1', 'bot-user-1')).resolves.toEqual([
        { name: 'research', description: 'Research a topic' },
      ])
      await expect(service.getSlashCommands('agent-1', 'other-user')).rejects.toMatchObject({
        status: 403,
      })
    })
  })

  describe('generateToken', () => {
    it('should generate a valid JWT for the bot user', async () => {
      const agent = {
        id: 'agent-1',
        userId: 'bot-user-1',
        ownerId: 'owner-1',
        config: {},
      }
      const botUser = {
        id: 'bot-user-1',
        email: 'agent-test@shadowob.bot',
        username: 'agent-test',
        displayName: 'Test Agent',
        avatarUrl: null,
      }

      const agentDao = createMockAgentDao({
        findById: vi.fn().mockResolvedValue(agent),
      })
      const userDao = createMockUserDao({
        findById: vi.fn().mockResolvedValue(botUser),
      })
      const logger = createMockLogger()

      const service = new BotService({
        agentDao: agentDao as any,
        userDao: userDao as any,
        logger: logger as any,
      })

      const result = await service.generateToken('agent-1', 'owner-1')
      expect(result.token).toBeDefined()
      expect(typeof result.token).toBe('string')
      expect(result.agent.id).toBe('agent-1')
      expect(result.botUser.id).toBe('bot-user-1')

      // Verify the token is valid
      const decoded = verifyToken(result.token)
      expect(decoded.userId).toBe('bot-user-1')
      expect(decoded.username).toBe('agent-test')
      expect(decoded.agentId).toBe('agent-1')
      expect(decoded.ownerId).toBe('owner-1')
      expect(agentDao.rotateCredential).toHaveBeenCalledWith(
        {},
        {
          agentId: 'agent-1',
          userId: 'bot-user-1',
          ownerId: 'owner-1',
          digest: expect.stringMatching(/^[0-9a-f]{64}$/),
          expiresAt: new Date(decoded.exp! * 1000),
        },
      )
      expect(agentDao.updateConfig).not.toHaveBeenCalled()
    })

    it('should throw 404 if agent not found', async () => {
      const agentDao = createMockAgentDao({
        findById: vi.fn().mockResolvedValue(null),
      })
      const userDao = createMockUserDao()
      const logger = createMockLogger()

      const service = new BotService({
        agentDao: agentDao as any,
        userDao: userDao as any,
        logger: logger as any,
      })

      await expect(service.generateToken('nonexistent', 'owner-1')).rejects.toThrow('Bot not found')
    })

    it('should throw 403 if not the owner', async () => {
      const agent = {
        id: 'agent-1',
        userId: 'bot-user-1',
        ownerId: 'owner-1',
      }

      const agentDao = createMockAgentDao({
        findById: vi.fn().mockResolvedValue(agent),
      })
      const userDao = createMockUserDao()
      const logger = createMockLogger()

      const service = new BotService({
        agentDao: agentDao as any,
        userDao: userDao as any,
        logger: logger as any,
      })

      await expect(service.generateToken('agent-1', 'other-owner')).rejects.toThrow(
        'Not the owner of this Bot',
      )
    })
  })

  describe('lifecycle', () => {
    it.each([
      true,
      false,
    ])('changes participation to %s once under the owner lock', async (enabled) => {
      const agent = {
        id: 'agent-1',
        ownerId: 'owner-1',
        userId: 'bot-1',
        status: enabled ? 'stopped' : 'running',
      }
      const agentDao = createMockAgentDao({
        findById: vi.fn().mockResolvedValue(agent),
        updateStatus: vi.fn().mockImplementation((_id, status) => Object.assign(agent, { status })),
      })
      const userDao = createMockUserDao()
      const service = new BotService({
        agentDao: agentDao as any,
        userDao: userDao as any,
        logger: createMockLogger() as any,
      })
      await expect(service.update(agent.id, 'someone-else', { enabled })).rejects.toMatchObject({
        status: 403,
      })
      expect(agentDao.updateStatus).not.toHaveBeenCalled()
      for (let retry = 0; retry < 2; retry++)
        expect((await service.update(agent.id, agent.ownerId, { enabled }))?.enabled).toBe(enabled)
      expect(agentDao.updateStatus).toHaveBeenCalledExactlyOnceWith(
        agent.id,
        enabled ? 'running' : 'stopped',
        expect.any(Object),
      )
      if (!enabled)
        expect(userDao.updateStatus).toHaveBeenCalledExactlyOnceWith(
          agent.userId,
          'offline',
          agentDao.updateStatus.mock.calls[0][2],
        )
    })

    it('deletes an unleased Bot and its Bot identity in the same transaction', async () => {
      const agent = {
        id: 'agent-1',
        userId: 'bot-user-1',
        ownerId: 'owner-1',
        status: 'running',
      }

      const agentDao = createMockAgentDao({
        findById: vi.fn().mockResolvedValue(agent),
        updateStatus: vi.fn().mockResolvedValue({ ...agent, status: 'stopped' }),
        deleteByUserIdAndId: vi.fn(),
      })
      const userDao = createMockUserDao()
      const logger = createMockLogger()

      const service = new BotService({
        agentDao: agentDao as any,
        userDao: userDao as any,
        logger: logger as any,
      })

      await service.delete('agent-1')
      expect(agentDao.assertNotRented).toHaveBeenCalledWith('agent-1', expect.any(Object))
      const tx = agentDao.assertNotRented.mock.calls[0]![1]
      expect(agentDao.deleteByUserIdAndId).toHaveBeenCalledWith('owner-1', 'agent-1', tx)
      expect(userDao.deleteBot).toHaveBeenCalledWith('bot-user-1', tx)
      expect(userDao.delete).not.toHaveBeenCalled()
    })
  })
})

// ═══════════════════════════════════════════════════════════════
// 3. AGENT HANDLER (HTTP API surface)
// ═══════════════════════════════════════════════════════════════

describe('Agent Handler (HTTP)', () => {
  async function authority(active: boolean, install = true) {
    const { Hono } = await import('hono')
    const { authMiddleware, createCredentialMiddleware } = await import(
      '../src/middleware/auth.middleware'
    )
    const agentDao = createMockAgentDao({ credentialActive: vi.fn().mockResolvedValue(active) })
    const resolve = vi.fn((name: string) => {
      if (name === 'agentDao') return agentDao
      throw new Error(name)
    })
    const app = new Hono()
    if (install) app.use('*', createCredentialMiddleware({ resolve } as never))
    app.get('/me', authMiddleware, (c) => c.json(c.get('actor')))
    const call = (raw: string) =>
      app.request('/me', { headers: { authorization: 'Bearer ' + raw } })
    return { agentDao, resolve, call }
  }
  const ids = { userId: 'bot-1', ownerId: 'owner-1', agentId: 'agent-1' }
  it('rejects unregistered and rotated credentials and never falls back to a signature alone', async () => {
    const { call, agentDao } = await authority(false)
    const token = signAgentToken(ids)
    const res = await call(token)
    expect(res.status).toBe(401)
    expect(await res.json()).toMatchObject({ code: 'BOT_CREDENTIAL_REVOKED' })
    expect(agentDao.credentialActive).toHaveBeenCalledWith(
      'agent-1',
      'owner-1',
      'bot-1',
      expect.stringMatching(/^[a-f0-9]{64}$/),
    )
    const bare = await authority(true, false)
    expect((await bare.call(token)).status).toBe(401)
    expect(
      (await bare.call(signAccessToken({ userId: 'owner-1', sessionId: 'device' }))).status,
    ).toBe(401)
    expect(bare.resolve).not.toHaveBeenCalled()
  })
  it('rejects plaintext, incorrect signatures, incomplete claims and expired JWTs without a database lookup', async () => {
    const { call, resolve } = await authority(true)
    const { default: jwt } = await import('jsonwebtoken')
    const payload = {
      ...ids,
      typ: 'agent',
      jti: 'credential',
      aud: 'shadow:agent',
      iss: process.env.JWT_ISSUER ?? 'shadow',
    }
    for (const candidate of [
      'opaque-value',
      jwt.sign(payload, 'unrecognized-key', { expiresIn: 60 }),
      jwt.sign(payload, process.env.JWT_SECRET!, { expiresIn: -5 }),
      signAgentToken({ userId: ids.userId }),
    ])
      expect((await call(candidate)).status).toBe(401)
    expect(resolve).not.toHaveBeenCalled()
  })
  it('binds the active signed Bot to its exact agent and human owner', async () => {
    const { call, agentDao } = await authority(true)
    const res = await call(signAgentToken(ids))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      userId: ids.userId,
      ownerId: ids.ownerId,
      botId: ids.agentId,
      kind: 'bot',
    })
    expect(agentDao.credentialActive).toHaveBeenCalledTimes(1)
  })

  it('should return 409 when creating agent with duplicate username', async () => {
    const { Hono } = await import('hono')
    const { createBotHandler } = await import('../src/modules/agents/routes/bot.handler')

    const app = new Hono()

    const container = {
      resolve: (name: string) => {
        if (name === 'botService') {
          return {
            create: vi.fn().mockRejectedValue(
              Object.assign(new Error('Username already taken'), {
                status: 409,
              }),
            ),
          }
        }
        if (name === 'mediaService') {
          return {
            normalizeMediaUrl: vi.fn((url: string | null | undefined) => url ?? null),
            resolveAvatarUrl: vi.fn((url: string | null | undefined) => url ?? null),
            resolveMediaUrl: vi.fn((url: string | null | undefined) => url ?? null),
          }
        }
        if (name === 'agentListingDao') return { findByAgentIds: vi.fn().mockResolvedValue([]) }
        if (name === 'rentalContractDao')
          return { findActiveByListingId: vi.fn().mockResolvedValue(null) }
        if (name === 'botPolicyService') {
          return {
            getRemoteConfig: vi.fn(),
            getPolicies: vi.fn(),
            upsertPolicies: vi.fn(),
            deletePolicy: vi.fn(),
          }
        }
        throw new Error(`Unknown dependency: ${name}`)
      },
    }

    app.use('*', async (c, next) => {
      c.set('user', { userId: 'owner-1', tokenKind: 'jwt' })
      await next()
    })
    app.route('/api/bots', createBotHandler(container as never))

    const res = await app.request('/api/bots', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Dup Bot',
        username: 'dup-bot',
        kernelType: 'openclaw',
        config: {},
      }),
    })

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error).toBe('Username already taken')
  })
})
