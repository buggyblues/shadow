export { ShadowRequestError } from './request-error'
import { installClientMethods } from './client-methods'
import { AccountTransport } from './account/transport'
export { ShadowPlatformError } from './account/transport'
export * from './account/types'
export * from './business'
export {
  watchConversation,
  type AccountEventSocket,
  type ConversationChange,
  type ConversationListener,
} from './account/conversations'
import { IdentityMethods } from './account/identity'
import { ProjectsMethods } from './account/projects'
import { HostingMethods } from './account/hosting'
import { CommunityMethods } from './account/community'

/** Browser clients use a single first-party cookie. In Node supply a per-user
 * cookie-aware fetch function. No account bearer token is generated or retained. */
export class ShadowPlatformClient extends AccountTransport {}
export interface ShadowPlatformClient
  extends IdentityMethods,
    ProjectsMethods,
    HostingMethods,
    CommunityMethods {}

installClientMethods(ShadowPlatformClient, [
  IdentityMethods,
  ProjectsMethods,
  HostingMethods,
  CommunityMethods,
])
