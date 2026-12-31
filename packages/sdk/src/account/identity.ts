import { AccountTransport, base, part } from './transport'
import {
  type ShadowCreator,
  type ShadowProfileUpdate,
  type ShadowAccountSession,
  type ShadowAccountPermissions,
  type ShadowSignInMethods,
  type ShadowSignInIntent,
  type ShadowAccountDevice,
  type ShadowAccountLogin,
} from './types'

export class IdentityMethods extends AccountTransport {
  signInMethods() {
    return this.api<ShadowSignInMethods>('/api/auth/methods')
  }
  beginSignIn(intent: ShadowSignInIntent) {
    return this.api<{ url: string }>('/api/auth/federation/start', 'POST', intent)
  }
  finishSignIn(proof: string) {
    return this.api<{ returnTo: string; linked: boolean }>('/api/auth/federation/finish', 'POST', {
      proof,
    })
  }
  desktopSignInCode() {
    return this.api<{ code: string }>('/api/auth/federation/device')
  }
  signUp(input: {
    email: string
    password: string
    name: string
    username?: string
    inviteCode?: string
    rememberMe?: boolean
  }) {
    return this.api<ShadowAccountLogin>('/api/auth/sign-up/email', 'POST', input)
  }
  signIn(input: { email: string; password: string; rememberMe?: boolean }) {
    return this.api<ShadowAccountLogin>('/api/auth/sign-in/email', 'POST', input)
  }
  startPasswordReset(input: { email: string; locale?: string }) {
    return this.api<{ ok: boolean; expiresIn: number }>(
      '/api/auth/password-reset/start',
      'POST',
      input,
    )
  }
  completePasswordReset(input: { token: string; newPassword: string; confirmPassword: string }) {
    return this.api<{ ok: boolean }>('/api/auth/password-reset/complete', 'POST', input)
  }
  signOut() {
    return this.api<{ success: boolean }>('/api/auth/sign-out', 'POST', {})
  }
  session() {
    return this.api<ShadowAccountSession | null>(base + 'session')
  }
  me() {
    return this.api<ShadowCreator>(base + 'me')
  }
  updateProfile(input: ShadowProfileUpdate) {
    return this.api<ShadowCreator>(base + 'me', 'PATCH', input)
  }
  permissions(signal?: AbortSignal) {
    return this.request<ShadowAccountPermissions>(base + 'me/permissions', { signal })
  }
  creator(id: string) {
    return this.api<ShadowCreator>(base + 'creators/' + part(id))
  }
  creatorByHandle(handle: string) {
    return this.api<ShadowCreator>(base + 'creators/by-handle/' + part(handle))
  }
  devices() {
    return this.api<{ items: ShadowAccountDevice[] }>(base + 'sessions')
  }
  revokeDevice(id: string) {
    return this.api<void>(base + 'sessions/' + part(id), 'DELETE')
  }
}
