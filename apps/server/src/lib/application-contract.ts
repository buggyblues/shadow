import { z } from 'zod'
import { patchEnv } from './application-env'
import { revision } from './sandbox-contract'
import { workspacePath } from './workspace-limits'

export const appGeneration = z.number().int().min(0).max(2147483646)
export const publishApp = z
  .object({
    generation: appGeneration,
    revision,
    entry: workspacePath
      .refine((p) => p === 'auto' || /\.(?:js|mjs|cjs|py|html)$/.test(p))
      .default('auto'),
    env: patchEnv.optional(),
  })
  .strict()
export type Application = { entry: string; revision: number; domain: string }
export function applicationZone(raw = process.env.SHADOW_APP_DOMAIN ?? '') {
  const zone = raw.trim().toLowerCase()
  if (!zone) return ''
  if (
    zone.length > 210 ||
    /\.\d+$/.test(zone) ||
    !zone.includes('.') ||
    zone.split('.').some((label) => !/^([a-z0-9]|[a-z0-9][a-z0-9-]{0,61}[a-z0-9])$/.test(label))
  )
    throw Error('Invalid application domain')
  return zone
}
export const appHost = (id: string, zone: string) => 'app-' + id + '.' + zone

export type AppRelease = Application & { generation: number }
export type AppLog = { generation: number; output: string; updatedAt: string }
export function promote(previous: AppRelease | null, history: AppRelease[], next: AppRelease) {
  if (previous?.generation === next.generation) return history
  return (previous ? [previous, ...history] : history).slice(0, 5)
}
export function appPeers(raw = '{}') {
  return new Map(
    Object.entries(
      z
        .record(z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/), z.number().int().min(1024).max(65535))
        .parse(JSON.parse(raw)),
    ),
  )
}

export function appEntry(files: { name: string }[], requested: string) {
  const names = new Set(files.map((f) => f.name))
  if (requested !== 'auto')
    return names.has(requested) || (names.has('package.json') && requested.startsWith('dist/'))
      ? requested
      : undefined
  return (
    [
      'server.mjs',
      'server.js',
      'server.cjs',
      'app.py',
      'main.py',
      'index.mjs',
      'index.js',
      'public/index.html',
      'dist/index.html',
      'index.html',
    ].find((name) => names.has(name)) ?? (names.has('package.json') ? 'dist/index.html' : undefined)
  )
}
// Login aliases can change while an application's DNS proof is still valid.
export function overlapsAccountHost(name: string) {
  const sites = [process.env.SHADOW_ACCOUNT_ORIGIN, ...(process.env.SHADOW_ACCOUNT_ALIASES ?? '').split(',')]
  return sites.some(origin=>{
    if(!origin?.trim())return false
    const host = new URL(origin.trim()).hostname.replace(/[.]$/, '')
    return host===name || host.endsWith('.'+name) || name.endsWith('.'+host)
  })
}

export function customDomain(
  input: string,
  zone: string,
  allowed = process.env.SHADOW_APP_CUSTOM_ZONES ?? '',
) {
  const name = applicationZone(input)
  if (overlapsAccountHost(name)) throw Error('Protected account domain')
  if (!name || name === zone || name.endsWith('.' + zone) || zone.endsWith('.' + name))
    throw Error('Protected application domain')
  if (
    !allowed
      .split(',')
      .map((s) => applicationZone(s))
      .some((parent) => parent && name.endsWith('.' + parent))
  )
    throw Error('Unapproved custom domain')
  return name
}
