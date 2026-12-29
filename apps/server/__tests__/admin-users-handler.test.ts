import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { createAdminHandler } from '../src/modules/admin/routes/admin.handler'

function createTestApp(deps: Record<string, unknown>) {
  const app = new Hono()
  app.use('*', async (c, next) => {
    if (c.req.header('authorization') === 'Bearer access-token')
      c.set('user', {
        userId: 'admin-user-1',
        username: 'admin',
        typ: 'access',
        tokenKind: 'jwt',
        sessionId: 'device',
      })
    await next()
  })
  const testDeps = {
    mediaService: {
      resolveAvatarUrl: vi.fn((value: string | null | undefined) => value ?? null),
      resolveMediaUrl: vi.fn((value: string | null | undefined) => value ?? null),
    },
    ...deps,
  }
  app.route(
    '/api/admin',
    createAdminHandler({
      resolve: (name: string) => {
        if (name === 'accessService')
          return {
            platformOperator: vi.fn().mockResolvedValue({ id: 'admin-user-1', isAdmin: true }),
          }
        const value = testDeps[name as keyof typeof testDeps]
        if (value) return value
        throw new Error(`Unexpected dependency: ${name}`)
      },
    } as never),
  )
  return app
}

function createAdminUseCase() {
  return {
    getUserById: vi.fn().mockResolvedValue({ id: 'admin-user-1', isAdmin: true }),
    getUsers: vi.fn().mockResolvedValue({
      items: [
        {
          id: 'user-1',
          email: 'pengye91@example.com',
          username: 'pengye91_209538',
          displayName: 'pengye91',
          avatarUrl: null,
          status: 'online',
          isBot: false,
          createdAt: '2026-03-23T01:54:53.354Z',
        },
      ],
      total: 42,
      limit: 20,
      offset: 40,
    }),
  }
}

describe('admin users handler', () => {
  it('passes server-side search, filters, sort, and pagination to the use case', async () => {
    const adminUseCase = createAdminUseCase()
    const app = createTestApp({ adminUseCase })

    const response = await app.request(
      '/api/admin/users?limit=20&offset=40&search=pengye91_209538&status=online&type=user&sortBy=username&sortOrder=asc',
      { headers: { Authorization: 'Bearer access-token' } },
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      items: [
        {
          id: 'user-1',
          email: 'pengye91@example.com',
          username: 'pengye91_209538',
          displayName: 'pengye91',
          avatarUrl: null,
          status: 'online',
          isBot: false,
          createdAt: '2026-03-23T01:54:53.354Z',
        },
      ],
      total: 42,
      limit: 20,
      offset: 40,
      nextOffset: 41,
    })
    expect(adminUseCase.getUsers).toHaveBeenCalledWith(
      expect.objectContaining({
        limit: 20,
        offset: 40,
        search: 'pengye91_209538',
        status: 'online',
        isBot: false,
        sortBy: 'username',
        sortOrder: 'asc',
      }),
    )
  })

  it('uses the same page shape for a default request and stops after the last row', async () => {
    const adminUseCase = createAdminUseCase()
    const app = createTestApp({ adminUseCase })

    const { items } = await adminUseCase.getUsers()
    adminUseCase.getUsers.mockResolvedValue({ items, total: 1, offset: 0, limit: 50 })
    const response = await app.request('/api/admin/users?search=pengye91_209538', {
      headers: { Authorization: 'Bearer access-token' },
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      total: 1,
      offset: 0,
      limit: 50,
      nextOffset: null,
      items: [
        {
          id: 'user-1',
          email: 'pengye91@example.com',
          username: 'pengye91_209538',
          displayName: 'pengye91',
          avatarUrl: null,
          status: 'online',
          isBot: false,
          createdAt: '2026-03-23T01:54:53.354Z',
        },
      ],
    })
  })
  it('keeps credential material out of profile edits and rejects undeclared privilege fields', async () => {
    const updateUser = vi.fn().mockResolvedValue({
      id: 'user-1',
      username: 'member',
      displayName: 'New name',
      passwordHash: 'test-only',
      internalToken: 'test-only',
    })
    const app = createTestApp({ adminUseCase: { ...createAdminUseCase(), updateUser } })
    const patch = (body: object) =>
      app.request('/api/admin/users/user-1', {
        headers: { Authorization: 'Bearer access-token', 'content-type': 'application/json' },
        method: 'PATCH',
        body: JSON.stringify(body),
      })
    const response = await patch({ displayName: 'New name' })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      id: 'user-1',
      username: 'member',
      displayName: 'New name',
      avatarUrl: null,
    })
    for (const input of [
      { isAdmin: true },
      { passwordHash: 'bad' },
      { displayName: 'x'.repeat(65) },
      {},
    ])
      expect((await patch(input)).status).toBe(400)
    expect(updateUser).toHaveBeenCalledTimes(1)
  })
})
