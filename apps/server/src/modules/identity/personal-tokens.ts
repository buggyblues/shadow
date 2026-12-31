import type { AuthenticatedUserLike } from '../../security/actor'

/**
 * Classify the registered route template, never user-controlled path segments.
 * Exact money operations take precedence over the parent shop/message routes.
 * New, unclassified routes are closed to scoped credentials.
 */
export function personalTokenAllows(scopes: readonly string[], method: string, template: string) {
  if (!template.startsWith('/api/')) return false
  const path = template.slice(5).replace(/:[\w]+/g, ':')
  const read = method === 'GET' || method === 'HEAD'
  const has = (scope: string) => scopes.includes(scope)
  const resource = (name: string) => has(name + (read ? ':read' : ':write'))
  const [root = '', sub, child] = path.split('/')
  if (
    root === 'tokens' ||
    root === 'oauth' ||
    (root === 'auth' && path !== 'auth/me' && path !== 'auth/users/:') ||
    path === 'bots/:/token'
  )
    return false
  if (has('*')) return true
  if (root === 'admin') return has('admin:*')
  if (root === 'auth') return resource('user')
  if (root === 'wallet') return read && has('economy:wallet:read')
  if (root === 'v1' && sub === 'recharge') return resource('economy:recharge')
  if (root === 'economy' && sub && ['assets', 'tips', 'gifts', 'settlements'].includes(sub))
    return resource('economy:' + sub)
  if (
    !read &&
    (path.endsWith('/purchase') ||
      (path === 'shops/:/orders' && method === 'POST') ||
      path === 'orders/:/cancel' ||
      path === 'orders/:/complete' ||
      path === 'paid-files/:/open' ||
      path === 'marketplace/contracts')
  )
    return has('economy:orders:write')
  if (root === 'shops' && child === 'assets') return resource('economy:assets')
  if (
    (root === 'servers' && child === 'shop') ||
    path === 'me/shop' ||
    (root === 'users' && child === 'shop') ||
    ['shops', 'commerce', 'entitlements', 'orders', 'products', 'paid-files'].includes(root)
  )
    return resource('commerce')
  if (root === 'servers' && child === 'workspace') return resource('workspaces')
  if (root === 'servers' && child === 'channels') return resource('channels')
  if (root === 'servers') {
    if (
      child &&
      !['access', 'join', 'leave', 'members', 'join-requests', 'invite', 'desktop-layout'].includes(
        child,
      )
    )
      return false
    return resource('servers')
  }
  if (root === 'channels') {
    if (sub === 'dm' || (child && ['messages', 'pins', 'polls', 'threads'].includes(child)))
      return resource('messages')
    return resource('channels')
  }
  if (root === 'messages' || root === 'threads' || root === 'mentions') return resource('messages')
  if (root === 'media' || root === 'attachments') return resource('attachments')
  if (root === 'friends') return resource('friends')
  if (root === 'membership') return read && has('membership:read')
  if (root === 'bots') return method === 'POST' && !sub ? has('bots:create') : has('bots:manage')
  return false
}

/** A profile grant excludes the private email address and subscription details. */
export function delegatedProfile<T extends { email: string; membership: unknown }>(
  actor: AuthenticatedUserLike,
  profile: T,
) {
  const scopes = actor.scopes ?? []
  if (actor.tokenKind !== 'pat' || scopes.includes('*')) return profile
  const { email, membership, ...basic } = profile
  return {
    ...basic,
    ...(scopes.includes('user:email') ? { email } : {}),
    ...(scopes.includes('membership:read') ? { membership } : {}),
  }
}
