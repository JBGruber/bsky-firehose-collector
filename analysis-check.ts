import assert from 'assert'
import pg from 'pg'
import { sql } from 'kysely'
import { createDb } from './src/db/index.js'
import { ensureAnalysisRole } from './src/util/analysisRole.js'

// R0.4: the `analysis` login, set up the way the collector does it at start.
//
// Needs a THROWAWAY Postgres -- this creates a role and a table in it.
// ANALYSIS_DB_PORT (default 55432) on 127.0.0.1, user/password collector,
// database collector-db, e.g.
//   docker run -d --rm --name analysis-pg -p 127.0.0.1:55432:5432 \
//     -e POSTGRES_USER=collector -e POSTGRES_PASSWORD=collector \
//     -e POSTGRES_DB=collector-db postgres:17
//   npx tsx analysis-check.ts
//
// It connects through the published port, so Postgres sees a network
// connection and checks the password, as it does for an analyst.
const port = Number(process.env.ANALYSIS_DB_PORT ?? 55432)
const url = (user: string, password: string) =>
  `postgres://${user}:${encodeURIComponent(password)}@127.0.0.1:${port}/collector-db`

const admin = createDb(url('collector', 'collector'), { max: 2 })

const asAnalysis = async <T>(password: string, fn: (c: pg.Client) => Promise<T>): Promise<T> => {
  const c = new pg.Client({ connectionString: url('analysis', password) })
  await c.connect()
  try {
    return await fn(c)
  } finally {
    await c.end()
  }
}

const fails = async (c: pg.Client, query: string, pattern: RegExp) => {
  await assert.rejects(c.query(query), pattern, query)
  console.log(`  refused: ${query}`)
}

await sql`drop table if exists post`.execute(admin)
await sql`create table post (uri text, "indexedAt" timestamptz) partition by range ("indexedAt")`.execute(admin)
await sql`create table post_202701 partition of post for values from ('2027-01-01') to ('2027-02-01')`.execute(admin)
await sql`insert into post values ('at://a', '2027-01-02')`.execute(admin)

// a quote in the password, so the quoting inside Postgres is tested too
const first = "it's-a-test"
await ensureAnalysisRole(admin, first)
await ensureAnalysisRole(admin, first)
console.log('set up twice')

// a partition created after the grant
await sql`create table post_202702 partition of post for values from ('2027-02-01') to ('2027-03-01')`.execute(admin)
await sql`insert into post values ('at://b', '2027-02-02')`.execute(admin)

await asAnalysis(first, async (c) => {
  const { rows } = await c.query(`
    select current_setting('temp_file_limit') as tfl,
           current_setting('statement_timeout') as st,
           current_setting('idle_in_transaction_session_timeout') as iit,
           current_setting('max_parallel_workers_per_gather') as pw,
           current_setting('default_transaction_read_only') as ro,
           (select count(*)::int from post) as n`)
  assert.deepStrictEqual(rows[0], { tfl: '10GB', st: '1h', iit: '15min', pw: '2', ro: 'on', n: 2 })
  console.log('limits as set; reads both partitions')

  await fails(c, `insert into post values ('at://x', '2027-01-03')`, /read-only transaction/)
  await c.query('set default_transaction_read_only = off')
  await fails(c, `insert into post values ('at://x', '2027-01-03')`, /permission denied for table post/)
  await fails(c, 'create temp table t as select 1', /permission denied to create temporary tables/)
  await fails(c, 'create table public.t (x int)', /permission denied for schema public/)
  await fails(c, `set temp_file_limit = '100GB'`, /permission denied to set parameter "temp_file_limit"/)
})

// a new password replaces the old one, and a limit set by hand is removed
await sql`alter role analysis set work_mem = '1GB'`.execute(admin)
const second = 'second-password'
await ensureAnalysisRole(admin, second)
await assert.rejects(asAnalysis(first, async () => {}), /password authentication failed/)
const workMem = await asAnalysis(second, async (c) => (await c.query('show work_mem')).rows[0].work_mem)
assert.notStrictEqual(workMem, '1GB')
console.log('new password works, old one refused; a stray setting is reset')

await sql`drop table post`.execute(admin)
await admin.destroy()
console.log('analysis-check: all passed')
