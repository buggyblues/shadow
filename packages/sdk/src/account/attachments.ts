import { SHADOW_PROJECT_ATTACHMENT_MAX_BYTES } from './types'
export function attachmentBody(
  input: object,
  file: File,
  limit: number = SHADOW_PROJECT_ATTACHMENT_MAX_BYTES,
) {
  if (file.size < 1 || file.size > limit)
    throw RangeError('File must contain 1 to ' + limit + ' bytes')
  if (
    ['', '.', '..'].includes(file.name.trim()) ||
    /[\p{Cc}\p{Cf}/\\]/u.test(file.name) ||
    new TextEncoder().encode(file.name).length > 255
  )
    throw TypeError('Invalid attachment filename')
  const body = new FormData()
  body.set('message', JSON.stringify(input))
  body.set('file', file, file.name)
  return body
}
