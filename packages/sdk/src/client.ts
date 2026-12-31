import { installClientMethods } from './client-methods'
import { RestTransport } from './rest/transport'
import { IdentityMethods } from './rest/identity'
import { BotsMethods } from './rest/bots'
import { CommunityMethods } from './rest/community'
import { ApplicationsMethods } from './rest/applications'
import { MessagingMethods } from './rest/messaging'
import { StorageMethods } from './rest/storage'
import { CommerceMethods } from './rest/commerce'
import { BillingMethods } from './rest/billing'
import { ComputeMethods } from './rest/compute'

const groups = [
  IdentityMethods,
  BotsMethods,
  CommunityMethods,
  ApplicationsMethods,
  MessagingMethods,
  StorageMethods,
  CommerceMethods,
  BillingMethods,
  ComputeMethods,
] as const

// Methods share one transport and retain their original receiver, including subclass overrides.
export class ShadowClient extends RestTransport {}
export interface ShadowClient
  extends IdentityMethods,
    BotsMethods,
    CommunityMethods,
    ApplicationsMethods,
    MessagingMethods,
    StorageMethods,
    CommerceMethods,
    BillingMethods,
    ComputeMethods {}

installClientMethods(ShadowClient, groups)
