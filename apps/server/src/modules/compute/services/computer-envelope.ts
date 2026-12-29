import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import { controlKeyFile } from '../../../lib/workload-binding'
import type { AccessGrant } from './computer-access.service'

// NPH3 | AES-GCM(DEK) | AES-GCM(profile). Each box is nonce[12] | tag[16] | ciphertext.
// The wrap authenticates the ciphertext digest, so key rotation never reads a plaintext profile.
const magic = Buffer.from('NPH3')
const head = 64
export const maxProfileBytes = 32 * 1024 * 1024 - head - 28
const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
const pack = (key: Buffer, value: Buffer, aad: string) => {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(aad))
  const data = Buffer.concat([cipher.update(value), cipher.final()])
  return Buffer.concat([nonce, cipher.getAuthTag(), data])
}
const unpack = (key: Buffer, box: Buffer, aad: string) => {
  if (box.length <= 28) throw Error('Private home authentication failed')
  const cipher = createDecipheriv('aes-256-gcm', key, box.subarray(0, 12))
  cipher.setAAD(Buffer.from(aad))
  cipher.setAuthTag(box.subarray(12, 28))
  const value = cipher.update(box.subarray(28))
  try {
    cipher.final()
    return value
  } catch {
    value.fill(0)
    throw Error('Private home authentication failed')
  }
}

export async function homeEnvelope<T>(
  g: AccessGrant,
  run: (home: {
    fingerprint: string
    seal: (checkpoint: string, value: Buffer) => Buffer
    open: (checkpoint: string, sealed: Buffer) => Buffer
  }) => Promise<T>,
) {
  if (!g.spec || g.hostingId) throw Error('Invalid private home')
  const file = process.env.SHADOW_PRIVATE_HOME_KEY_FILE
  if (!file || file === process.env.SHADOW_SESSION_KEY_FILE)
    throw Error('Dedicated private home key required')
  const root = await controlKeyFile(file)
  const derive = (info: string) => createHmac('sha256', root).update(info).digest()
  const wrap = derive(['private-home-v3', 'key', g.id, g.userId, g.workspaceId].join('/'))
  try {
    return await run({
      fingerprint: derive('private-home-v3/cluster').toString('hex'),
      seal(checkpoint, value) {
        const key = randomBytes(32)
        try {
          const data = pack(key, value, 'private-home-v3/data/' + checkpoint)
          const wrapper = pack(wrap, key, 'private-home-v3/wrap/' + checkpoint + '/' + hash(data))
          return Buffer.concat([magic, wrapper, data])
        } finally {
          key.fill(0)
        }
      },
      open(checkpoint, sealed) {
        if (!sealed.subarray(0, 4).equals(magic) || sealed.length <= head + 28)
          throw Error('Private home authentication failed')
        const data = sealed.subarray(head)
        const key = unpack(
          wrap,
          sealed.subarray(4, head),
          'private-home-v3/wrap/' + checkpoint + '/' + hash(data),
        )
        try {
          return unpack(key, data, 'private-home-v3/data/' + checkpoint)
        } finally {
          key.fill(0)
        }
      },
    })
  } finally {
    root.fill(0)
    wrap.fill(0)
  }
}
