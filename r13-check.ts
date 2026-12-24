import assert from 'assert'
import { spawn, ChildProcess } from 'child_process'
import { createWriteStream } from 'fs'
import { mkdtemp, rm } from 'fs/promises'
import { get } from 'http'
import { createServer, connect, AddressInfo, Server, Socket } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { sql } from 'kysely'
import { createDb } from './src/db/index.js'

// R1.3 against the real process: `node dist/index.js` (run `yarn build` first)
// with its database behind a proxy this script switches on and off.
//
// Needs a THROWAWAY Postgres -- the collector migrates it and writes to it.
// R13_DB_PORT (default 55432) on 127.0.0.1, user/password collector,
// database collector-db, e.g.
//   docker run -d --rm --name r13-pg -p 127.0.0.1:55432:5432 \
//     -e POSTGRES_USER=collector -e POSTGRES_PASSWORD=collector \
//     -e POSTGRES_DB=collector-db postgres:17
//
// The streams read the live relay unless COLLECTOR_SUBSCRIPTION_ENDPOINT says
// otherwise; with a live relay the check also sees rows written again after
// the database comes back.
const dbPort = Number(process.env.R13_DB_PORT ?? 55432)
const outage = Number(process.env.R13_OUTAGE_MS ?? 15_000)

const freePort = async (): Promise<number> => {
  const s = createServer()
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  const { port } = s.address() as AddressInfo
  await new Promise((r) => s.close(r))
  return port
}

/** a TCP proxy to the database that refuses connections while it is down */
class Switch {
  private server: Server | null = null
  private sockets = new Set<Socket>()
  constructor(readonly port: number) {}
  async up() {
    this.server = createServer((client) => {
      const upstream = connect(dbPort, '127.0.0.1')
      for (const s of [client, upstream]) {
        this.sockets.add(s)
        s.on('close', () => this.sockets.delete(s))
        s.on('error', () => {})
      }
      client.pipe(upstream).pipe(client)
    })
    await new Promise<void>((r) => this.server!.listen(this.port, '127.0.0.1', r))
  }
  async down() {
    const server = this.server
    this.server = null
    for (const s of this.sockets) s.destroy()
    if (server) await new Promise((r) => server.close(r))
  }
}

const health = (port: number) =>
  new Promise<{ code: number; body: any } | null>((resolve) => {
    const req = get({ host: '127.0.0.1', port, path: '/health' }, (res) => {
      let data = ''
      res.on('data', (c) => (data += c))
      res.on('end', () => resolve({ code: res.statusCode ?? 0, body: JSON.parse(data) }))
    })
    req.on('error', () => resolve(null))
    req.setTimeout(3_000, () => req.destroy())
  })

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const until = async <T>(fn: () => Promise<T | null | false | undefined>, ms: number): Promise<T | null> => {
  const t = Date.now()
  while (Date.now() - t < ms) {
    const v = await fn()
    if (v) return v
    await sleep(250)
  }
  return null
}

const start = async (dbProxyPort: number, healthPort: number, dataDir: string, logFile: string) => {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    COLLECTOR_DB_HOST: '127.0.0.1',
    COLLECTOR_DB_PORT: String(dbProxyPort),
    COLLECTOR_DB_USER: 'collector',
    COLLECTOR_DB_PASSWORD: 'collector',
    COLLECTOR_DB_DATABASE: 'collector-db',
    COLLECTOR_PORT: String(healthPort),
    COLLECTOR_LISTENHOST: '127.0.0.1',
    COLLECTOR_DATA_DIR: dataDir,
    COLLECTOR_DB_RETRY_MAX_DELAY_MS: '2000',
    // R1.5: a database that is back is noticed by the next probe; well inside
    // the 30s the check allows for it
    COLLECTOR_DB_PROBE_MS: '5000',
    // R2.2a: off by default, since this is about the database and the floor
    // would refuse every spill on a machine with under 100 GiB free. Set
    // R13_SPILL_FLOOR_GB above the free space to run the outage at the floor.
    COLLECTOR_SPILL_FLOOR_GB: process.env.R13_SPILL_FLOOR_GB ?? '0',
    COLLECTOR_STATS_INTERVAL_MS: '5000',
    // R0.4: so that startup sets up the analysis login, as on the server
    COLLECTOR_ANALYSIS_PASSWORD: 'r13-check',
    // lag must not move anything to disk here: this is about the database
    COLLECTOR_SHED_LIKES_LAG_MS: '864000000',
    COLLECTOR_SHED_REPOSTS_LAG_MS: '864000000',
    COLLECTOR_SPILL_LAG_MS: '864000000',
  }
  for (const k of ['COLLECTOR_SUBSCRIPTION_ENDPOINT', 'COLLECTOR_LABEL_SUBSCRIPTION_ENDPOINT']) {
    if (process.env[k]) env[k] = process.env[k]
  }
  const child = spawn('node', ['dist/index.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  const out = createWriteStream(logFile, { flags: 'a' })
  child.stdout!.pipe(out)
  child.stderr!.pipe(out)
  const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)))
  return { child, exited }
}

const alive = (child: ChildProcess) => child.exitCode === null && child.signalCode === null

const rowsWritten = (body: any): number =>
  (body?.streams ?? []).reduce((n: number, s: any) => n + (s.rowsWritten ?? 0), 0)

const main = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r13-check-'))
  const logFile = join(dir, 'collector.log')
  const db = new Switch(await freePort())
  const healthPort = await freePort()
  let failures = 0
  const step = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn()
      console.log(`  ok   ${name}`)
    } catch (err: any) {
      failures++
      console.log(`  FAIL ${name}: ${err.message}`)
    }
  }

  console.log('R1.3 -- a connection lost while a transaction holds it')
  await step('fails the transaction, not the process', async () => {
    await db.up()
    const pool = createDb(`postgres://collector:collector@127.0.0.1:${db.port}/collector-db`, { max: 2 })
    try {
      const tx = pool.transaction().execute(async (trx) => {
        await sql`select 1`.execute(trx)
        // the client is checked out and idle between statements, which is
        // when the pool is not listening to it
        await sleep(500)
        await sql`select 2`.execute(trx)
      })
      await sleep(200)
      await db.down()
      // without a listener on the client, the process is gone by now
      await assert.rejects(tx)
      await sleep(200)
    } finally {
      await pool.destroy().catch(() => {})
    }
  })

  console.log('R1.3 -- the collector process with its database switched off and on')
  let { child, exited } = await start(db.port, healthPort, join(dir, 'data'), logFile)
  try {
    await step('starts with the database unreachable, and /health says so', async () => {
      const h = await until(async () => {
        const r = await health(healthPort)
        return r?.body.status === 'waiting for database' ? r : null
      }, 15_000)
      assert.ok(h, 'no "waiting for database" from /health within 15s')
      assert.equal(h!.code, 503)
      assert.equal(h!.body.startup.step, 'database migrations')
      assert.match(h!.body.startup.lastError, /ECONNREFUSED/)
    })
    await step('keeps waiting inside the process rather than exiting', async () => {
      const before = (await health(healthPort))?.body.startup.attempts ?? 0
      await sleep(6_000)
      assert.ok(alive(child), 'the process exited')
      const after = await health(healthPort)
      assert.equal(after?.body.status, 'waiting for database')
      assert.ok(after!.body.startup.attempts > before, `attempts ${before} -> ${after!.body.startup.attempts}`)
    })
    await db.up()
    await step('starts collecting once the database answers', async () => {
      const h = await until(async () => {
        const r = await health(healthPort)
        return r && !['starting', 'waiting for database'].includes(r.body.status) ? r : null
      }, 20_000)
      assert.ok(h, 'still not running 20s after the database came up')
      assert.equal(h!.body.startup, undefined)
      assert.ok(alive(child))
    })
    const live = !process.env.COLLECTOR_SUBSCRIPTION_ENDPOINT
    let beforeOutage = 0
    if (live) {
      await step('writes rows from the live relay', async () => {
        const h = await until(async () => {
          const r = await health(healthPort)
          return r && rowsWritten(r.body) > 0 ? r : null
        }, 60_000)
        assert.ok(h, 'no rows written within 60s')
        beforeOutage = rowsWritten(h!.body)
      })
    }
    await db.down()
    await step(`survives the database going away for ${outage / 1000}s mid-run`, async () => {
      const t = Date.now()
      let answered = 0
      while (Date.now() - t < outage) {
        if (await health(healthPort)) answered++
        assert.ok(alive(child), 'the process exited')
        await sleep(1_000)
      }
      assert.ok(answered >= outage / 1000 - 3, `/health answered ${answered} times`)
    })
    await db.up()
    if (live) {
      await step('writes rows again once the database is back', async () => {
        const at = rowsWritten((await health(healthPort))?.body)
        const h = await until(async () => {
          const r = await health(healthPort)
          return r &&
            rowsWritten(r.body) > at &&
            r.body.streams.every((s: any) => !s.dbUnavailable)
            ? r
            : null
        }, 30_000)
        assert.ok(h, `rowsWritten stuck at ${at} (was ${beforeOutage} before the outage), or a stream still reports the database unavailable`)
        assert.ok(alive(child))
      })
    }
    await step('stops cleanly on SIGTERM', async () => {
      const t = Date.now()
      child.kill('SIGTERM')
      const code = await exited
      assert.equal(code, 0)
      assert.ok(Date.now() - t < 10_000, `took ${Date.now() - t}ms`)
    })

    await db.down()
    ;({ child, exited } = await start(db.port, healthPort, join(dir, 'data'), logFile))
    await step('a SIGTERM while waiting for the database stops it at once', async () => {
      const h = await until(async () => {
        const r = await health(healthPort)
        return r?.body.status === 'waiting for database' ? r : null
      }, 15_000)
      assert.ok(h, 'never reported waiting for the database')
      const t = Date.now()
      child.kill('SIGTERM')
      const code = await exited
      assert.equal(code, 0)
      assert.ok(Date.now() - t < 2_000, `took ${Date.now() - t}ms`)
    })
  } finally {
    if (alive(child)) child.kill('SIGKILL')
    await db.down()
  }

  console.log(`\ncollector log: ${logFile}`)
  console.log(failures === 0 ? 'all checks passed' : `${failures} check(s) failed`)
  if (failures === 0 && !process.env.R13_KEEP) await rm(dir, { recursive: true, force: true })
  process.exit(failures === 0 ? 0 : 1)
}

main()
