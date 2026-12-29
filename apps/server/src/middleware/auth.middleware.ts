import { matchedRoutes } from 'hono/route'
import { personalTokenAllows } from '../modules/identity/personal-tokens'
import { resolveBearer } from '../modules/identity/credentials'
import { createHash } from 'node:crypto'
import type { Context, Next } from 'hono'
import type { AppContainer } from '../bootstrap/services'
import {
  type Actor,
  type AuthenticatedUserLike,
  actorFromAuthenticatedUser,
} from '../security/actor'

declare module 'hono' {
  interface ContextVariableMap {
    user: AuthenticatedUser
    actor: Actor
  }
}

export type AuthenticatedUser = AuthenticatedUserLike

function parseScopes(scope: string | null | undefined): string[] {
  return (scope ?? '')
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

function enforcePatScope(c: Context, user: AuthenticatedUser): Response | null {
  if (user.tokenKind !== 'pat') return null
  const route = matchedRoutes(c).find((r) => r.method !== 'ALL' && !r.path.endsWith('*'))
  if (route && personalTokenAllows(user.scopes ?? [], c.req.method, route.path)) return null
  return c.json(
    {
      ok: false,
      error: 'Forbidden: API token scope does not allow this operation',
      code: 'INSUFFICIENT_PAT_SCOPE',
    },
    403,
  )
}

function setAuthenticatedContext(c: Context, user: AuthenticatedUser) {
  c.set('user', user)
  c.set('actor', actorFromAuthenticatedUser(user))
}

// Route guards consume an already verified principal. A handler mounted
// without the credential resolver must fail closed, even for a signed JWT.
export async function authMiddleware(c: Context, next: Next): Promise<Response | undefined> {
  const current = c.get('user')
  if (!current) {
    const supplied = c.req.header('authorization')?.startsWith('Bearer ')
    return c.json(
      {
        ok: false,
        error: 'Unauthorized: Missing or invalid token',
        code: supplied ? 'ACCESS_TOKEN_INVALID' : 'AUTH_TOKEN_MISSING',
      },
      401,
    )
  }
  const denied = enforcePatScope(c, current)
  if (denied) return denied
  if (!c.get('actor')) c.set('actor', actorFromAuthenticatedUser(current))
  await next()
}

export function createCredentialMiddleware(container: AppContainer) {
  return async (c: Context, next: Next): Promise<Response | undefined> => {
    const header = c.req.header('authorization')
    if (!header?.startsWith('Bearer ')) {
      await next()
      return
    }
    const raw = header.slice(7)
    try {
      if (raw.startsWith('pat_')) {
        const dao = container.resolve('apiTokenDao')
        const token = await dao.findByHash(createHash('sha256').update(raw).digest('hex'))
        if (!token)
          return c.json(
            { ok: false, error: 'Unauthorized: Invalid API token', code: 'PAT_TOKEN_INVALID' },
            401,
          )
        if (token.expiresAt && token.expiresAt <= new Date())
          return c.json(
            { ok: false, error: 'Unauthorized: API token expired', code: 'PAT_TOKEN_EXPIRED' },
            401,
          )
        const user: AuthenticatedUser = {
          userId: token.userId,
          tokenKind: 'pat',
          tokenId: token.id,
          scopes: parseScopes(token.scope),
          expiresAt: token.expiresAt?.toISOString() ?? null,
        }
        const denied = enforcePatScope(c, user)
        if (denied) return denied
        setAuthenticatedContext(c, user)
        if (!token.lastUsedAt || Date.now() - token.lastUsedAt.getTime() >= 60_000)
          void dao.updateLastUsed(token.id).catch(() => {})
      } else {
        const user = await resolveBearer(container, raw)
        if (user) setAuthenticatedContext(c, user)
      }
    } catch (error) {
      const failure = error as { code?: string; status?: number }
      if (failure.status === 401)
        return c.json(
          { ok: false, code: failure.code, error: 'Unauthorized: Credential revoked' },
          401,
        )
      return c.json({ ok: false, code: 'AUTHENTICATION_UNAVAILABLE' }, 503)
    }
    await next()
  }
}
