import { randomUUID } from 'node:crypto'
import type { Sql } from 'postgres'

const devices = new Map<string, string>()
export function deviceId(userId: string) {
  const id = devices.get(userId)
  if (!id) throw new Error('Seed a test device before issuing an access token for ' + userId)
  return id
}

// Reproduce the canonical human accounts in isolated compute-only schemas.
export async function installComputeOwners(client: Sql, ...ids: string[]) {
  await client`create table users (like public.users including all)`
  await client`create table user_sessions (like public.user_sessions including all)`
  await seedTestDevices(client, ...ids)
}

export async function seedTestDevices(client: Sql, ...ids: string[]) {
  for (const id of ids) {
    await client`insert into users(id,email,username,password_hash) values
    (${id},${id + '@example.test'},${id.replaceAll('-', '')},'!')`
    const device = randomUUID()
    await client`insert into user_sessions(id,user_id,refresh_token_hash,credential_expires_at)
        values(${device},${id},${randomUUID()},now()+interval '1 day')`
    devices.set(id, device)
  }
}
