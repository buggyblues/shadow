export type ResourceKind =
  | 'server'
  | 'shop'
  | 'space_app'
  | 'product'
  | 'order'
  | 'attachment'
  | 'wallet'
  | 'rental-contract'
  | 'agent'
  | 'channel'
  | 'user'
  | 'message'
  | 'inviteCode'
  | 'config'
  | 'profileComment'

export type ScopeKind = 'platform' | 'server' | 'shop' | 'workspace' | 'user' | 'channel'

export type ResourceRef = {
  kind: ResourceKind
  id: string
}

export type ScopeRef = {
  kind: ScopeKind
  id?: string
}

export type ScopedResourceRef = {
  scope: ScopeRef
  resource: ResourceRef
}

export const RESOURCE_SCOPE_PARENT: Partial<Record<ResourceKind, ScopeKind[]>> = {
  space_app: ['server'],
  product: ['shop'],
  order: ['shop', 'user'],
  attachment: ['server', 'workspace', 'user'],
  wallet: ['user'],
  'rental-contract': ['user', 'server'],
  agent: ['user', 'server'],
  channel: ['server', 'user'],
}
