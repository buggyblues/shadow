import { createAccountConversation } from '../modules/messaging/routes/conversation.handler'
import { createReceiptHandler } from '../modules/billing/routes/receipts'
import { createMailboxHandler } from '../modules/identity/routes/mailbox'
import { createRewardsHandler } from '../modules/billing/routes/rewards'
import { createResourceDirectory } from '../modules/compute/routes/inventory'
import contract from '../../../../packages/contracts/account-business.v1.json' with { type: 'json' }
import { createProjectInvitations } from '../modules/projects/routes/project-invitations'
import { createAccountCommerce } from '../modules/commerce/account'

export type BusinessOperation = (typeof contract.operations)[number]
function accountGroup(source: string, path: string) {
  const ops = contract.operations.filter((op) => op.source === source)
  if (!ops.length) throw Error('Missing account module ' + source)
  const bindings = new Map<string, BusinessOperation>()
  const operations = ops.map((op) => {
    if (path !== '/' && op.path !== path && !op.path.startsWith(path + '/'))
      throw Error('Wrong account prefix ' + op.path)
    const key = op.method + ' ' + (path === '/' ? op.path : op.path.slice(path.length) || '/')
    bindings.set(key, op)
    return key
  })
  return { path, operations, bindings }
}
export const businessPath = contract.base
export const businessModels = contract.schemas
// Multipart readers enforce their own byte limit before parsing. Select
// those routes by method and exact contract path before any JSON reader.
const uploads = contract.operations
  .filter((op) => op.multipart)
  .map((op) => ({
    method: op.method,
    path: new RegExp('^' + businessPath + op.path.replace(/:\w+/g, '[^/]+') + '$'),
  }))
export const isBusinessUpload = (req: { method: string; path: string }) =>
  uploads.some((op) => op.method === req.method && op.path.test(req.path))

import type { Hono } from 'hono'
import type { AppContainer } from './services'
import { createAdminHandler } from '../modules/admin/routes/admin.handler'
import { createBotHandler } from '../modules/agents/routes/bot.handler'
import { createApiTokenHandler } from '../modules/integrations/routes/api-token.handler'
import { createAuthHandler } from '../modules/identity/routes/auth.handler'
import { createChannelHandler } from '../modules/messaging/routes/channel.handler'
import { createConfigHandler } from '../modules/admin/routes/config.handler'
import { createContentFeedHandler } from '../modules/community/routes/content-feed.handler'
import { createDiscoverHandler } from '../modules/community/routes/discover.handler'
import { createEconomyHandler } from '../modules/billing/routes/economy.handler'
import { createFeatureFlagsHandler } from '../modules/admin/routes/feature-flags.handler'
import { createContactControls } from '../modules/social/routes/contact-controls'
import { createFriendshipHandler } from '../modules/social/routes/friendship.handler'
import { createInviteHandler } from '../modules/social/routes/invite.handler'
import {
  createAttachmentMediaHandler,
  createMediaHandler,
  createAvatarUploadHandler,
  createSignedMediaHandler,
} from '../modules/storage/routes/media.handler'
import { createMembershipHandler } from '../modules/membership/routes/membership.handler'
import { createMentionHandler } from '../modules/messaging/routes/mention.handler'
import { createMessageHandler } from '../modules/messaging/routes/message.handler'
import { createModelProxyHandler } from '../modules/compute/routes/model-proxy.handler'
import { createOAuthHandler } from '../modules/integrations/routes/oauth.handler'
import { createPaidFileHandler } from '../modules/commerce/routes/paid-file.handler'
import { createProfileCommentHandler } from '../modules/social/routes/profile-comment.handler'
import { createRechargeHandler } from '../modules/billing/routes/recharge.handler'
import { createRentalHandler } from '../modules/agents/routes/rental.handler'
import { createSearchHandler } from '../modules/community/routes/search.handler'
import { createServerHandler } from '../modules/community/routes/server.handler'
import { createShopHandler } from '../modules/commerce/routes/shop.handler'
import { createSpaceAppHandler } from '../modules/applications/routes/space-app.handler'
import { createTaskCenterHandler } from '../modules/agents/routes/task-center.handler'
import { createVoiceMessageHandler } from '../modules/messaging/routes/voice-message.handler'
import { createWorkspaceHandler } from '../modules/storage/routes/workspace.handler'
// Ordered by HTTP precedence. Public proof and media routes must precede
// authenticated catch-alls. The account surface is opt-in per operation.
export interface CloudRoute {
  owner: string
  path: string | null
  create: (container: AppContainer) => Hono
  account?: {
    path: string
    operations: readonly string[]
    bindings: ReadonlyMap<string, BusinessOperation>
  }
}
export const cloudRoutes: readonly CloudRoute[] = [
  {
    owner: 'projects',
    path: null,
    create: createProjectInvitations,
    account: accountGroup('projectInvitations', '/project-invitations'),
  },
  {
    owner: 'messaging',
    path: null,
    create: createAccountConversation,
    account: accountGroup('conversation', '/'),
  },
  {
    owner: 'compute',
    path: null,
    create: createResourceDirectory,
    account: accountGroup('inventory', '/'),
  },
  {
    owner: 'commerce',
    path: null,
    create: createAccountCommerce,
    account: accountGroup('account', '/'),
  },
  {
    owner: 'storage',
    path: null,
    create: createAvatarUploadHandler,
    account: accountGroup('avatars', '/account'),
  },
  // Public reads have to be mounted before authenticated /api/* groups.
  {
    owner: 'agents',
    path: '/api/marketplace',
    create: createRentalHandler,
    account: accountGroup('rentals', '/rentals'),
  },
  { owner: 'storage', path: '/api', create: createSignedMediaHandler },
  { owner: 'admin', path: '/api', create: createFeatureFlagsHandler },
  { owner: 'admin', path: '/api', create: createConfigHandler },
  {
    owner: 'identity',
    path: '/api/mailbox',
    create: createMailboxHandler,
    account: accountGroup('mailbox', '/mailbox'),
  },
  {
    owner: 'identity',
    path: '/api/auth',
    create: createAuthHandler,
    account: accountGroup('auth', '/account'),
  },
  {
    owner: 'integrations',
    path: '/api/oauth',
    create: createOAuthHandler,
    account: accountGroup('oauth', '/oauth'),
  },
  { owner: 'compute', path: '/api/ai/v1', create: createModelProxyHandler },
  { owner: 'compute', path: '/api/ai/anthropic', create: createModelProxyHandler },
  { owner: 'integrations', path: '/api/tokens', create: createApiTokenHandler },
  { owner: 'commerce', path: '/api', create: createPaidFileHandler },
  { owner: 'applications', path: '/api', create: createSpaceAppHandler },
  { owner: 'storage', path: '/api', create: createWorkspaceHandler },
  {
    owner: 'community',
    path: '/api/servers',
    create: createServerHandler,
    account: accountGroup('spaces', '/servers'),
  },
  {
    owner: 'messaging',
    path: '/api',
    create: createChannelHandler,
    account: accountGroup('channels', '/'),
  },
  { owner: 'messaging', path: '/api', create: createMentionHandler },
  { owner: 'messaging', path: '/api', create: createVoiceMessageHandler },
  {
    owner: 'messaging',
    path: '/api',
    create: createMessageHandler,
    account: accountGroup('messages', '/'),
  },
  {
    owner: 'community',
    path: '/api',
    create: createContentFeedHandler,
    account: accountGroup('feed', '/'),
  },
  {
    owner: 'community',
    path: '/api/search',
    create: createSearchHandler,
    account: accountGroup('messageSearch', '/search'),
  },
  {
    owner: 'social',
    path: null,
    create: createContactControls,
    account: accountGroup('contacts', '/friends'),
  },
  {
    owner: 'social',
    path: '/api/friends',
    create: createFriendshipHandler,
    account: accountGroup('friends', '/friends'),
  },
  { owner: 'storage', path: '/api', create: createAttachmentMediaHandler },
  { owner: 'storage', path: '/api/media', create: createMediaHandler },
  {
    owner: 'agents',
    path: '/api/bots',
    create: createBotHandler,
    account: accountGroup('bots', '/bots'),
  },
  {
    owner: 'social',
    path: '/api/invite-codes',
    create: createInviteHandler,
    account: accountGroup('invitations', '/invite-codes'),
  },
  {
    owner: 'membership',
    path: '/api/membership',
    create: createMembershipHandler,
    account: accountGroup('membership', '/membership'),
  },
  {
    owner: 'admin',
    path: '/api/admin',
    create: createAdminHandler,
    account: accountGroup('admin', '/admin'),
  },
  {
    owner: 'agents',
    path: '/api',
    create: createTaskCenterHandler,
    account: accountGroup('tasks', '/'),
  },
  {
    owner: 'commerce',
    path: '/api',
    create: createShopHandler,
    account: accountGroup('shop', '/'),
  },
  {
    owner: 'billing',
    path: '/api/rewards',
    create: createRewardsHandler,
    account: accountGroup('rewards', '/rewards'),
  },
  {
    owner: 'billing',
    path: '/api/wallet/receipts',
    create: createReceiptHandler,
    account: accountGroup('receipts', '/wallet/receipts'),
  },
  {
    owner: 'billing',
    path: '/api/economy',
    create: createEconomyHandler,
    account: accountGroup('economy', '/economy'),
  },
  { owner: 'social', path: '/api/profile-comments', create: createProfileCommentHandler },
  {
    owner: 'billing',
    path: '/api/v1/recharge',
    create: createRechargeHandler,
    account: accountGroup('recharge', '/recharge'),
  },
  {
    owner: 'community',
    path: '/api/discover',
    create: createDiscoverHandler,
    account: accountGroup('discovery', '/discover'),
  },
]

// The two mounts share the same stateless handler graph and rate limiters.
// Only dependency containers are keys. Subjects, sessions and inputs stay request-local.
const deployments = new WeakMap<AppContainer, Map<CloudRoute, Hono>>()
export function handlerFor(container: AppContainer, route: CloudRoute) {
  let handlers = deployments.get(container)
  if (!handlers) {
    handlers = new Map()
    deployments.set(container, handlers)
  }
  let handler = handlers.get(route)
  if (!handler) {
    handler = route.create(container)
    handlers.set(route, handler)
  }
  return handler
}

export function mountClientRoutes(app: Hono, container: AppContainer) {
  for (const route of cloudRoutes)
    if (route.path) app.route(route.path, handlerFor(container, route))
}
