import type { Context, MiddlewareHandler } from 'hono'
import type { AppContainer } from '../../bootstrap/services'
import { createActorContext } from '../../security/actor-context'

// An account's current operator role and a credential's delegation are
// independent. A public profile, email or wildcard scope cannot grant a role.
export async function isOperator(container: AppContainer, c: Context) {
  const actor = c.get('actor')
  return Boolean(actor && (await container.resolve('accessService').platformOperator(actor)))
}
export function operatorOnly(container: AppContainer): MiddlewareHandler {
  return async (c, next) => {
    if (!(await isOperator(container, c)))
      return c.json(
        { ok: false, code: 'ADMIN_REQUIRED', error: 'Forbidden: admin access required' },
        403,
      )
    await next()
  }
}

// Only a live human device may manage sign-in methods and approve application access.
export const requireDevice: MiddlewareHandler = async (c, next) => {
  if (c.get('actor')?.kind !== 'user' || !c.get('user')?.sessionId)
    return c.json({ ok: false, code: 'DEVICE_SESSION_REQUIRED' }, 403)
  await next()
}
