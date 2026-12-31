import { createHash } from 'node:crypto'
import type { AppContainer } from '../../bootstrap/services'
import { apiError } from '../../lib/api-error'
import { type JwtPayload, verifyToken } from '../../lib/jwt'
import type { AuthenticatedUserLike } from '../../security/actor'
import { deviceActive } from './sessions'

// Invalid signatures, expired tokens and unrelated Bearer schemes have no
// local authority. In particular they never trigger storage lookups.
export async function resolveBearer(
  container: AppContainer,
  raw: string,
): Promise<AuthenticatedUserLike | undefined> {
  let claim: JwtPayload
  try {
    claim = verifyToken(raw, ['access', 'agent'])
  } catch {
    return
  }
  if (claim.typ === 'access') {
    if (!claim.sessionId || !(await deviceActive(container, claim.userId, claim.sessionId)))
      throw apiError('SESSION_REVOKED', 401)
    return { ...claim, tokenKind: 'jwt' }
  }
  const { agentId, ownerId, userId } = claim
  if (
    !agentId ||
    !ownerId ||
    !userId ||
    !claim.exp ||
    !(await container
      .resolve('agentDao')
      .credentialActive(agentId, ownerId, userId, createHash('sha256').update(raw).digest('hex')))
  )
    throw apiError('BOT_CREDENTIAL_REVOKED', 401)
  return { ...claim, tokenKind: 'jwt' }
}
