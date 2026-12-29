import { createHmac, timingSafeEqual } from 'node:crypto'

export interface LaunchTokenPayload {
  authority: string
  serverId: string
  spaceAppId: string
  appKey: string
  actorKind?: string
  userId?: string | null
  botId?: string | null
  ownerId?: string | null
  exp: number
}

function launchSecret() {
  if (!process.env.JWT_SECRET) throw Error('JWT_SECRET is required for Space App authorization')
  return process.env.JWT_SECRET
}

function signLaunchPayload(payload: string) {
  return createHmac('sha256', launchSecret()).update(payload).digest('base64url')
}

export function createLaunchToken(payload: LaunchTokenPayload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const signature = signLaunchPayload(body)
  return `sat_v1.${body}.${signature}`
}

export function parseLaunchToken(token: string): LaunchTokenPayload {
  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== 'sat_v1') {
    throw Object.assign(new Error('Invalid app launch token'), {
      status: 401,
      reason: 'invalid_launch_token',
    })
  }
  const body = parts[1]!
  const signature = parts[2]!
  const expected = signLaunchPayload(body)
  if (!assertSignature(signature, expected)) {
    throw Object.assign(new Error('Invalid app launch token'), {
      status: 401,
      reason: 'invalid_launch_token_signature',
    })
  }
  let payload: unknown
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as unknown
  } catch {
    throw Object.assign(new Error('Invalid app launch token payload'), {
      status: 401,
      reason: 'invalid_launch_token_payload',
    })
  }
  if (
    !payload ||
    typeof payload !== 'object' ||
    !('serverId' in payload) ||
    !('spaceAppId' in payload) ||
    !('appKey' in payload) ||
    !('exp' in payload) ||
    !('authority' in payload) ||
    typeof payload.authority !== 'string' ||
    typeof payload.serverId !== 'string' ||
    typeof payload.spaceAppId !== 'string' ||
    typeof payload.appKey !== 'string' ||
    typeof payload.exp !== 'number'
  ) {
    throw Object.assign(new Error('Invalid app launch token payload'), {
      status: 401,
      reason: 'invalid_launch_token_payload',
    })
  }
  if (payload.exp <= Math.floor(Date.now() / 1000)) {
    throw Object.assign(new Error('Space App launch token expired'), {
      status: 401,
      reason: 'launch_token_expired',
    })
  }
  return payload as unknown as LaunchTokenPayload
}

function assertSignature(signature: string, expected: string) {
  const a = Buffer.from(signature)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}
