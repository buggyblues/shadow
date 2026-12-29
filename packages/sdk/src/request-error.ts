/** Common status and application code for REST and browser session requests. */
export class ShadowRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

export function requestErrorCode(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return 'request_failed'
  const data = payload as Record<string, unknown>
  const code = data.code ?? data.error
  return typeof code === 'string' && code.length ? code : 'request_failed'
}
