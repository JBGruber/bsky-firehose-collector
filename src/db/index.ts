// pg is CommonJS and its exports are not statically analysable, so a named
// ESM import of Pool resolves to undefined at runtime
import pg from 'pg'
const { Pool } = pg
import { Kysely, Migrator, PostgresDialect } from 'kysely'
import { DatabaseSchema } from './schema.js'
import { migrationProvider } from './migrations.js'
import { describeError, envInt, logError } from '../util/common.js'

export type DbOptions = {
  max?: number
  /** 0 disables the timeout (used for migrations, which may legitimately run long) */
  statementTimeoutMs?: number
}

/**
 * The one place the connection details are assembled, so that the collector and
 * `dist/backfill.js` cannot end up pointed at different databases.
 */
export const connectionStringFromEnv = (): string => {
  if (process.env.COLLECTOR_POSTGRES_URL) return process.env.COLLECTOR_POSTGRES_URL
  const host = process.env.COLLECTOR_DB_HOST || 'localhost'
  const port = parseInt(process.env.COLLECTOR_DB_PORT || '5432', 10)
  const user = process.env.COLLECTOR_DB_USER || 'collector'
  const password = process.env.COLLECTOR_DB_PASSWORD || 'collector'
  const database = process.env.COLLECTOR_DB_DATABASE || 'collector-db'
  return `postgres://${user}:${password}@${host}:${port}/${database}`
}

/** where the connection came from -- the URL itself carries a password */
export const describeConnection = (): string =>
  process.env.COLLECTOR_POSTGRES_URL
    ? 'COLLECTOR_POSTGRES_URL'
    : `${process.env.COLLECTOR_DB_HOST || 'localhost'}:${process.env.COLLECTOR_DB_PORT || '5432'}/${process.env.COLLECTOR_DB_DATABASE || 'collector-db'}`

export const createDb = (
  connectionString: string,
  opts: DbOptions = {},
): Database => {
  const pool = new Pool({
    connectionString,
    max: opts.max ?? envInt('COLLECTOR_DB_POOL_MAX', 15),
    connectionTimeoutMillis: envInt('COLLECTOR_DB_CONNECT_TIMEOUT_MS', 10_000),
    idleTimeoutMillis: envInt('COLLECTOR_DB_IDLE_TIMEOUT_MS', 30_000),
    statement_timeout:
      opts.statementTimeoutMs ??
      envInt('COLLECTOR_DB_STATEMENT_TIMEOUT_MS', 60_000),
  })

  // A lost connection -- a database restart, a crash, a network blip -- is an
  // 'error' event on its client, and an 'error' event nobody listens for takes
  // the process down. The pool listens only while a client is idle: once a
  // query or transaction has checked it out, the event had no listener, and
  // the collector exited if Postgres went away while a write held a connection
  // (R1.3; r13-check.ts). So every client gets its own listener as it connects. The
  // query using the client fails by itself and is handled where it was issued;
  // the pool drops the client when it comes back. One line, because the error
  // carries the whole client object.
  pool.on('connect', (client) => {
    client.on('error', (err) => {
      logError(`database connection lost (the pool replaces it): ${describeError(err)}`)
    })
  })
  // still required: the pool re-emits an idle client's error here, and the
  // listener above has already logged it
  pool.on('error', () => {})

  return new Kysely<DatabaseSchema>({
    dialect: new PostgresDialect({ pool }),
  })
}

/**
 * Migrations run on their own short-lived pool so that DDL is not subject to the
 * ingest pool's statement timeout, and so a slow migration cannot occupy the
 * connections the collector needs.
 */
export const migrateToLatest = async (connectionString: string) => {
  const db = createDb(connectionString, { max: 2, statementTimeoutMs: 0 })
  try {
    const migrator = new Migrator({ db, provider: migrationProvider })
    const { error } = await migrator.migrateToLatest()
    if (error) throw error
  } finally {
    await db.destroy()
  }
}

export type Database = Kysely<DatabaseSchema>
