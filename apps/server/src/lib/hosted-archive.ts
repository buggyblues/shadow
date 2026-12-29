import { promisify } from 'node:util'
import { crc32, inflateRaw } from 'node:zlib'
import {
  HostedAppError,
  invalidFile,
  maxStaticBytes,
  maxStaticFile,
  maxStaticFiles,
  staticPath,
  tooLarge,
} from './hosted-app-contract'
import { workspacePath } from './workspace-limits'

const inflate = promisify(inflateRaw)
const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

// Small static packages only. Read the original filenames before any path
// normalization, never extract to disk, and enforce limits during inflation.
// No encryption, spanning, Zip64, special files or arbitrary compression codecs.
export async function unpackHostedZip(base64: string) {
  if (base64.length > Math.ceil(maxStaticFile / 3) * 4) tooLarge()
  const data = Buffer.from(base64, 'base64')
  if (data.length > maxStaticFile) tooLarge()
  if (data.length < 22 || data.toString('base64') !== base64) invalidFile()
  const u16 = (offset: number) => data.readUInt16LE(offset)
  const u32 = (offset: number) => data.readUInt32LE(offset)
  try {
    let end = data.length - 22
    const min = Math.max(0, end - 65535)
    while (end >= min && (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== data.length))
      end--
    if (end < min || u32(end + 4) !== 0 || u16(end + 8) !== u16(end + 10)) invalidFile()
    const count = u16(end + 10),
      central = u32(end + 16)
    if (count > maxStaticFiles * 2) tooLarge()
    if (!count || central + u32(end + 12) !== end) invalidFile()
    const files = new Map<string, Buffer>(),
      names = new Set<string>()
    let pos = central,
      total = 0
    for (let i = 0; i < count; i++) {
      if (pos + 46 > end || u32(pos) !== 0x02014b50 || u16(pos + 34) !== 0) invalidFile()
      const flags = u16(pos + 8),
        method = u16(pos + 10),
        sum = u32(pos + 16)
      const size = u32(pos + 24),
        packed = u32(pos + 20),
        len = u16(pos + 28)
      const mode = (u32(pos + 38) >>> 16) & 0xf000,
        local = u32(pos + 42)
      if ((flags & ~0x080e) !== 0 || (method !== 0 && method !== 8)) invalidFile()
      if (
        local + 30 > central ||
        u32(local) !== 0x04034b50 ||
        u16(local + 6) !== flags ||
        u16(local + 8) !== method ||
        u16(local + 26) !== len
      )
        invalidFile()
      const original = data.subarray(pos + 46, pos + 46 + len)
      const name = decode.decode(original)
      const start = local + 30 + len + u16(local + 28)
      if (
        !original.equals(data.subarray(local + 30, local + 30 + len)) ||
        start + packed > central ||
        names.has(name)
      )
        invalidFile()
      names.add(name)
      pos += 46 + len + u16(pos + 30) + u16(pos + 32)
      if (pos > end) invalidFile()
      if (name.endsWith('/')) {
        if (
          size !== 0 ||
          (mode && mode !== 0x4000) ||
          !workspacePath.safeParse(name.slice(0, -1)).success
        )
          invalidFile()
        continue
      }
      if (mode && mode !== 0x8000) invalidFile()
      if (files.size >= maxStaticFiles || size > maxStaticFile || (total += size) > maxStaticBytes)
        tooLarge()
      staticPath(name)
      const raw = data.subarray(start, start + packed)
      const body = method === 0 ? raw : await inflate(raw, { maxOutputLength: Math.max(1, size) })
      if (body.length !== size || crc32(body) !== sum) invalidFile()
      files.set(name, body)
    }
    if (pos !== end || !files.size) invalidFile()
    return files
  } catch (error) {
    if (error instanceof HostedAppError) throw error
    if ((error as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') tooLarge()
    return invalidFile()
  }
}
