import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import * as schema from './schema'

const connectionString =
  process.env.DATABASE_URL ?? 'postgresql://shadow:shadow@localhost:5432/shadow'

const queryClient = postgres(connectionString)
export const workerLockClient = postgres(connectionString, { max: 1 })

export const db = drizzle(queryClient, { schema })

export type Database = typeof db

export async function closeDatabaseConnections() {
  await Promise.all([queryClient.end({ timeout: 5 }), workerLockClient.end({ timeout: 5 })])
}

export type DatabaseTransaction = Parameters<Parameters<Database['transaction']>[0]>[0]
export type DatabaseExecutor = Database | DatabaseTransaction
