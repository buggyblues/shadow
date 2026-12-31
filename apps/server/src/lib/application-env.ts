import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { z } from 'zod'

// Keep executable search paths, interpreter flags and launcher variables under platform control.
const keyName = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
  .refine(
    (v) =>
      !/^(?:NODE|PYTHON|LD_|DYLD_|NPM_|PIP_|SHADOW_|NINOID_|RUST_|LC_|MALLOC_|GLIBC_|GCONV_|LOADER_|BASH_|GIT_|SSL_|OPENSSL_|ENV$|HOME$|HOST$|TZ$|LANGUAGE$|NLSPATH$|CDPATH$|FPATH$|PATH$|PORT$|LANG$|SHELL$|PWD$|IFS$|TMP)/.test(
        v,
      ),
  )
const value = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (s) => Buffer.byteLength(s) <= 4096 && !/[\0\n\r]/.test(s) && Buffer.from(s).toString() === s,
  )
export const patchEnv = z
  .record(keyName, value.nullable())
  .refine((v) => Object.keys(v).length <= 32)
const environment = z
  .record(keyName, value)
  .refine((v) => Object.keys(v).length <= 32 && Buffer.byteLength(JSON.stringify(v)) <= 16384)
export type AppEnvironment = { names: string[]; data: string }
function master() {
  const raw = process.env.SHADOW_APP_ENV_KEY ?? ''
  if (!/^[0-9a-f]{64}$/i.test(raw)) throw Error('Environment encryption unavailable')
  return Buffer.from(raw, 'hex')
}
export function openEnv(id: string, box?: AppEnvironment | null): Record<string, string> {
  if (!box) return {}
  const data = Buffer.from(box.data, 'base64')
  const cipher = createDecipheriv('aes-256-gcm', master(), data.subarray(0, 12))
  cipher.setAAD(Buffer.from('shadow-app-v1:' + id))
  cipher.setAuthTag(data.subarray(12, 28))
  const plain = Buffer.concat([cipher.update(data.subarray(28)), cipher.final()])
  return environment.parse(JSON.parse(plain.toString('utf8')))
}
export function updateEnv(
  id: string,
  box: AppEnvironment | null,
  changes: Record<string, string | null>,
) {
  const values = openEnv(id, box)
  for (const [name, val] of Object.entries(patchEnv.parse(changes))) {
    if (val === null) delete values[name]
    else values[name] = val
  }
  const names = Object.keys(values).sort()
  if (!names.length) return null
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', master(), iv)
  cipher.setAAD(Buffer.from('shadow-app-v1:' + id))
  const bytes = Buffer.concat([
    cipher.update(JSON.stringify(environment.parse(values))),
    cipher.final(),
  ])
  return { names, data: Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64') }
}
export function redactLog(text: string, values: Record<string, string>) {
  let result = text
  for (const v of Object.values(values).sort((a, b) => b.length - a.length))
    result = result.replaceAll(v, '[redacted]')
  return result.replaceAll('\0', '').slice(-8192)
}
