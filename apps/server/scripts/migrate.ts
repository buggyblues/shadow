import 'dotenv/config'
import { syncDatabaseSchema } from '../src/bootstrap/database'
import { closeDatabaseConnections } from '../src/db'

try {
  await syncDatabaseSchema()
} finally {
  await closeDatabaseConnections()
}
