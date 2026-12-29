import { OAuthGrantService } from './services/oauth-grant.service'
import { asClass } from 'awilix'
import { SafeHttpClient } from '../../infrastructure/safe-http-client'
import { ApiTokenUseCase } from './usecases/api-token.usecase'
import { ApiTokenDao } from './data/api-token.dao'
import { OAuthAppDao } from './data/oauth.dao'
import { OAuthAccountDao } from './data/oauth-account.dao'
import { OAuthService } from './services/oauth.service'
import { ExternalOAuthService } from './services/external-oauth.service'

export function integrationsServices() {
  return {
    safeHttpClient: asClass(SafeHttpClient).singleton(),
    apiTokenUseCase: asClass(ApiTokenUseCase).singleton(),
    apiTokenDao: asClass(ApiTokenDao).singleton(),
    oauthAppDao: asClass(OAuthAppDao).singleton(),
    oauthAccountDao: asClass(OAuthAccountDao).singleton(),
    oauthGrantService: asClass(OAuthGrantService).singleton(),
    oauthService: asClass(OAuthService).singleton(),
    externalOAuthService: asClass(ExternalOAuthService).singleton(),
  }
}
