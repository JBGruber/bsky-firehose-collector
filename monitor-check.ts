import assert from 'assert'
import { spawn } from 'child_process'
import { existsSync, readFileSync } from 'fs'
import { mkdtemp, rm } from 'fs/promises'
import { createServer, IncomingMessage } from 'http'
import { AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  AlertState,
  DAY,
  HOUR,
  MIN,
  advance,
  collectorFinding,
  digestDue,
  diskFinding,
  emptyTrack,
  formatDigest,
  growthPerDay,
  phaseAt,
  restartedBetween,
  rowsPerDay,
  scrub,
  trackWatermark,
  watermarkFinding,
} from './src/monitor/logic.js'

// E1 -- the monitor's rules with a clock of their own, then `node dist/monitor.js`
// (run `yarn build` first) against a fake ntfy, Healthchecks and /health.

let failures = 0
const check = (name: string, fn: () => void | Promise<void>) =>
  Promise.resolve()
    .then(fn)
    .then(() => console.log(`  ok   ${name}`))
    .catch((err) => {
      failures++
      console.log(`  FAIL ${name}: ${err.message}`)
    })

const T0 = Date.UTC(2026, 11, 24, 12, 0)
const TiB = 1024 ** 4
const opts = { clearAfterMs: 10 * MIN, repeatMs: 6 * HOUR }
const phases = {
  phase1Start: Date.UTC(2027, 0, 1),
  phase1End: Date.UTC(2027, 3, 1),
  collectionEnd: Date.UTC(2027, 9, 1),
}
const wm = (ageMs: number) =>
  watermarkFinding({ name: 'repo', hw: T0 - ageMs, ageMs, retentionMs: 72 * HOUR, context: [] })

const run = async () => {
  console.log('E1 -- one message per change of state')
  await check('worse is sent at once, at the priority of its level', () => {
    const alerts: Record<string, AlertState> = {}
    assert.equal(advance(alerts, wm(5 * MIN), T0, opts), null, 'nothing to say while fine')
    const warn = advance(alerts, wm(16 * MIN), T0, opts)
    assert.equal(warn?.priority, 4)
    assert.equal(advance(alerts, wm(20 * MIN), T0 + MIN, opts), null, 'same stage: silent')
    const crit = advance(alerts, wm(2.1 * HOUR), T0 + 2 * MIN, opts)
    assert.equal(crit?.priority, 5)
    assert.match(crit!.body, /relay keeps about 72\.0 h/)
  })
  await check('a critical alert repeats every 6 h, and hourly from 48 h', () => {
    const alerts: Record<string, AlertState> = {}
    advance(alerts, wm(3 * HOUR), T0, opts)
    assert.equal(advance(alerts, wm(8 * HOUR), T0 + 5 * HOUR, opts), null)
    assert.match(advance(alerts, wm(9 * HOUR), T0 + 6 * HOUR, opts)!.title, /^still: /)
    const at48 = advance(alerts, wm(49 * HOUR), T0 + 7 * HOUR, opts)
    assert.match(at48!.title, /about 23\.0 h left before data is lost/)
    assert.equal(advance(alerts, wm(49.5 * HOUR), T0 + 7.5 * HOUR, opts), null)
    assert.ok(advance(alerts, wm(50 * HOUR), T0 + 8 * HOUR, opts), 'hourly at this stage')
    const lost = advance(alerts, wm(73 * HOUR), T0 + 8.1 * HOUR, opts)
    assert.match(lost!.title, /data is now being lost/)
  })
  await check('better is announced only after 10 min, and only when the level changes', () => {
    const alerts: Record<string, AlertState> = {}
    advance(alerts, wm(30 * HOUR), T0, opts)
    // catching up: 30 h -> 5 h behind is a step down inside "critical"
    assert.equal(advance(alerts, wm(5 * HOUR), T0 + MIN, opts), null)
    assert.equal(advance(alerts, wm(5 * HOUR), T0 + 12 * MIN, opts), null, 'still critical: no message')
    // now current; the all-clear waits for 10 min of being fine
    assert.equal(advance(alerts, wm(3_000), T0 + 13 * MIN, opts), null)
    assert.equal(advance(alerts, wm(3_000), T0 + 20 * MIN, opts), null)
    const ok = advance(alerts, wm(3_000), T0 + 24 * MIN, opts)
    assert.match(ok!.title, /^OK: /)
    assert.equal(ok!.priority, 3)
    assert.deepEqual(alerts, {})
  })
  await check('a value flapping around a threshold sends one message, not one a minute', () => {
    const alerts: Record<string, AlertState> = {}
    let sent = 0
    for (let i = 0; i < 60; i++) {
      if (advance(alerts, wm(i % 2 ? 16 * MIN : 14 * MIN), T0 + i * MIN, opts)) sent++
    }
    assert.equal(sent, 1)
  })

  console.log('E1 -- check 1: the watermark')
  await check('escalates at 15 min, 2 h, 24 h, 48 h and 72 h', () => {
    const stages = [14 * MIN, 16 * MIN, 2.1 * HOUR, 25 * HOUR, 49 * HOUR, 73 * HOUR].map((a) => wm(a).stage)
    assert.deepEqual(stages, [0, 1, 2, 3, 4, 5])
    assert.match(wm(25 * HOUR).title, /about 47\.0 h left/)
  })
  await check('the escalation follows a shorter relay retention', () => {
    const f = (ageMs: number) =>
      watermarkFinding({ name: 'repo', hw: null, ageMs, retentionMs: 36 * HOUR, context: [] }).stage
    // retention - 48 h is already past at 2 h, so the count-down starts there
    assert.equal(f(3 * HOUR), 3)
    assert.match(watermarkFinding({ name: 'repo', hw: null, ageMs: 3 * HOUR, retentionMs: 36 * HOUR, context: [] }).title, /about 33\.0 h left/)
    assert.equal(f(13 * HOUR), 4, 'past retention - 24 h')
    assert.equal(f(37 * HOUR), 5)
  })
  await check('a backdated frame does not make the watermark old', () => {
    let t = emptyTrack()
    t = trackWatermark(t, T0 - 2_000, T0)
    // the highest seq of one batch was a PDS replaying 8.8 days of history
    t = trackWatermark(t, T0 - 8.8 * DAY, T0 + MIN)
    assert.equal(T0 + MIN - t.hw!, MIN + 2_000)
    t = trackWatermark(t, T0 + MIN - 1_000, T0 + 2 * MIN)
    assert.equal(t.hw, T0 + MIN - 1_000)
  })
  await check('a future frame cannot hide a stall: it ages from when it appeared', () => {
    let t = emptyTrack()
    t = trackWatermark(t, T0 + 30 * DAY, T0)
    t = trackWatermark(t, T0 + 30 * DAY, T0 + 3 * HOUR)
    assert.equal(T0 + 3 * HOUR - t.hw!, 3 * HOUR)
  })
  await check('a stream that stops ages; no reading at all changes nothing', () => {
    let t = trackWatermark(emptyTrack(), T0 - 1_000, T0)
    t = trackWatermark(t, T0 - 1_000, T0 + HOUR)
    t = trackWatermark(t, null, T0 + 2 * HOUR)
    assert.equal(t.hw, T0 - 1_000)
  })

  console.log('E1 -- check 2: the collector')
  await check('a restart is an uptime shorter than the time since the last reading', () => {
    assert.equal(restartedBetween(null, { at: T0, uptimeS: 5 }), false)
    assert.equal(restartedBetween({ at: T0, uptimeS: 1_000 }, { at: T0 + MIN, uptimeS: 1_060 }), false)
    assert.equal(restartedBetween({ at: T0, uptimeS: 1_000 }, { at: T0 + MIN, uptimeS: 20 }), true)
    // one that had been up for under a minute, restarted between two ticks
    assert.equal(restartedBetween({ at: T0, uptimeS: 50 }, { at: T0 + 8_000, uptimeS: 2 }), true)
    // the monitor itself was away for a day; the collector was not
    assert.equal(restartedBetween({ at: T0, uptimeS: 1_000 }, { at: T0 + DAY, uptimeS: 87_400 }), false)
  })
  await check('critical after 5 min without an answer; a warning above 3 restarts an hour', () => {
    const f = (unreachableMs: number | null, restartsLastHour = 0) =>
      collectorFinding({ unreachableMs, lastError: 'ECONNREFUSED', restartsLastHour, status: 'ok' })
    assert.equal(f(4 * MIN).stage, 0)
    assert.equal(f(5 * MIN).level, 'crit')
    assert.equal(f(null, 3).stage, 0)
    assert.equal(f(null, 4).level, 'warn')
  })

  console.log('E1 -- check 3: the disk')
  const sample = (at: number, freeTiB: number) => ({ at, free: freeTiB * TiB, total: 3.9 * TiB })
  await check('the growth rate needs 6 h of samples, then uses the oldest in 7 days', () => {
    const now = sample(T0, 3)
    assert.equal(growthPerDay([sample(T0 - 5 * HOUR, 3.01)], now), null)
    const g = growthPerDay([sample(T0 - 10 * DAY, 3.5), sample(T0 - 7 * DAY, 3.1), sample(T0 - DAY, 3.02)], now)
    assert.ok(Math.abs(g!.perDay - (0.1 / 7) * TiB) < 1e6, String(g!.perDay))
  })
  await check('warns months ahead, with the amount, when the end of phase 1 would leave under 15%', () => {
    const now = Date.UTC(2027, 0, 10)
    const f = diskFinding({
      now,
      sample: sample(now, 2.0),
      growth: { perDay: 0.018 * TiB, spanMs: 7 * DAY },
      phase: phaseAt(now, phases),
    })
    // 81 days at 0.018 TiB/day leaves 0.54 TiB, 14% of 3.9
    assert.equal(f.level, 'warn')
    assert.match(f.title, /disk: 44\.0 GiB more needed by 1 Apr 2027/)
    assert.match(f.body, /555 GiB \(14%\) free on 1 Apr 2027/)
    assert.match(f.body, /full in 111 days/)
  })
  await check('critical below 10 days to full, or under 5% left at the end of the phase', () => {
    const f = (freeTiB: number, perDayTiB: number) =>
      diskFinding({ now: T0, sample: sample(T0, freeTiB), growth: { perDay: perDayTiB * TiB, spanMs: DAY }, phase: phaseAt(T0, phases) })
    assert.equal(f(0.1, 0.011).level, 'crit')
    assert.match(f(0.1, 0.011).title, /disk full in 9 days/)
    assert.equal(f(3.5, 0).level, 'ok')
    assert.equal(f(0.15, 0).level, 'crit', 'under 5% now, and no growth known')
  })
  await check('the burn-in projects to the end of phase 1; phase 2 to the end of the collection', () => {
    assert.equal(phaseAt(T0, phases).projectTo, phases.phase1End)
    assert.equal(phaseAt(Date.UTC(2027, 4, 1), phases).projectTo, phases.collectionEnd)
    assert.equal(phaseAt(Date.UTC(2027, 9, 2), phases).name, 'ended')
  })

  console.log('E1 -- the digest')
  await check('rows per table against the median, skipping a window where counters were reset', () => {
    const history = []
    for (let d = 8; d >= 1; d--) history.push({ at: T0 - d * DAY, rows: { post: (8 - d) * 1000 } })
    // a crash reset the statistics two days ago, and counting started again
    history[6].rows.post = 10
    history[7].rows.post = 1_010
    const [post] = rowsPerDay(history, { at: T0, rows: { post: 2_010 } }, ['post'])
    assert.equal(post.last, 1000)
    assert.equal(post.days, 6, 'the window across the reset is left out')
    assert.equal(post.median, 1000)
  })
  await check('due at 08:00 Berlin, once a day, through the change to summer time', () => {
    // 07:59 and 08:00 CET are 06:59 and 07:00 UTC
    assert.equal(digestDue(Date.UTC(2026, 11, 24, 6, 59), null, 8), null)
    assert.equal(digestDue(Date.UTC(2026, 11, 24, 7, 0), null, 8), '2026-12-24')
    assert.equal(digestDue(Date.UTC(2026, 11, 24, 20, 0), '2026-12-24', 8), null)
    // 28 Mar 2027 is in CEST: 08:00 is 06:00 UTC
    assert.equal(digestDue(Date.UTC(2027, 2, 28, 6, 0), '2027-03-27', 8), '2027-03-28')
  })
  await check('stays under ntfy’s 4,096 bytes on a bad day', () => {
    const gaps = Array.from({ length: 400 }, (_, i) => ({ reason: 'disconnected', startedAt: T0 - i * MIN, endedAt: null }))
    const m = formatDigest({
      now: T0,
      phase: phaseAt(T0, phases),
      watermarks: [{ name: 'repo', ageMs: 3_000 }],
      rows: rowsPerDay([], { at: T0, rows: {} }, ['post', 'engagement']),
      gaps,
      dbBytes: 400 * 1024 ** 3,
      dbError: null,
      disk: null,
      collector: { reachable: true, status: 'ok', uptimeS: 3_600, restarts24h: 0, dropped: 3, streams: [] },
      active: Array.from({ length: 200 }, (_, i) => `alert ${i} (crit)`),
      heartbeat: false,
    })
    assert.ok(Buffer.byteLength(m.body) <= 4_000, `${Buffer.byteLength(m.body)} bytes`)
    assert.match(m.body, /^NO DEAD-MAN SWITCH/)
    assert.match(m.body, /Gaps open now: 400 \(disconnected 400\), longest 6\.7 h/)
    assert.match(m.body, /and 192 more/)
    assert.match(m.body, /Collector: ok/)
    assert.ok(!/truncated/.test(m.body), 'nothing had to be cut')
  })
  await check('DIDs and at:// URIs never leave in a message', () => {
    const s = scrub('duplicate key (uri)=(at://did:plc:abc123/app.bsky.feed.post/3k) for did:web:example.com')
    assert.ok(!/did:plc|did:web|at:\/\//.test(s), s)
  })

  await processChecks()

  console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`)
  process.exit(failures === 0 ? 0 : 1)
}

// --- the real process --------------------------------------------------------

type Got = { path: string; headers: IncomingMessage['headers']; body: string; at: number }

const processChecks = async () => {
  console.log('E1 -- `node dist/monitor.js` against a fake ntfy, Healthchecks and /health')
  const got: Got[] = []
  const fake = { ntfyFails: false }
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const path = req.url ?? ''
      if (path === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          status: 'ok',
          uptimeSeconds: Math.round(process.uptime()),
          drops: { total: 0 },
          streams: [{ name: 'repo', service: 'wss://bsky.network', connected: true, lagMs: 400, reconnects: 2, stalls: 0 }],
        }))
        return
      }
      got.push({ path, headers: req.headers, body, at: Date.now() })
      if (path === '/topic' && fake.ntfyFails) {
        res.writeHead(500).end()
        return
      }
      res.writeHead(200).end('{}')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as AddressInfo).port
  // a port nothing listens on: the database is down for the whole run
  const closed = await new Promise<number>((r) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as AddressInfo).port
      s.close(() => r(p))
    })
  })
  const dir = await mkdtemp(join(tmpdir(), 'monitor-check-'))
  const start = () => {
    const child = spawn('node', ['dist/monitor.js'], {
      env: {
        PATH: process.env.PATH,
        MONITOR_HEALTH_URL: `http://127.0.0.1:${port}/health`,
        MONITOR_DISK_PATH: dir,
        MONITOR_STATE_DIR: join(dir, 'state'),
        MONITOR_TICK_MS: '300',
        MONITOR_HEARTBEAT_MS: '3000',
        // always due, whatever the hour
        MONITOR_DIGEST_HOUR: '0',
        NTFY_URL: `http://127.0.0.1:${port}`,
        NTFY_TOPIC: 'topic',
        HEALTHCHECKS_URL: `http://127.0.0.1:${port}/hc`,
        COLLECTOR_DB_HOST: '127.0.0.1',
        COLLECTOR_DB_PORT: String(closed),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout!.on('data', (c) => (out += c))
    child.stderr!.on('data', (c) => (out += c))
    const exited = new Promise<number | null>((r) => child.on('exit', r))
    return { child, exited, log: () => out }
  }
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const until = async (fn: () => boolean, ms: number) => {
    const t = Date.now()
    while (Date.now() - t < ms) {
      if (fn()) return true
      await sleep(100)
    }
    return fn()
  }
  const posts = () => got.filter((g) => g.path === '/topic')
  const pings = () => got.filter((g) => g.path === '/hc')

  let m = start()
  try {
    await check('with the database down: a start notice, the digest and a heartbeat', async () => {
      assert.ok(await until(() => posts().length >= 2 && pings().length >= 1, 10_000), m.log())
      const [notice, digest] = posts()
      assert.match(String(notice.headers.title), /monitor started/)
      assert.equal(notice.headers.priority, '3')
      assert.match(String(digest.headers.title), /daily digest/)
      assert.match(digest.body, /Rows: database not readable from the monitor \(.*ECONNREFUSED/)
      assert.match(digest.body, /Watermark: repo not read yet, label not read yet/)
      assert.match(digest.body, /Collector: ok/)
      assert.match(pings()[0].body, /repo not read yet, label not read yet \| disk .* free \| collector ok/)
    })
    await check('pings the heartbeat at its own interval, not every tick', async () => {
      const t = Date.now()
      const before = pings().length
      await sleep(6_200)
      const n = pings().filter((p) => p.at >= t).length
      assert.ok(n >= 1 && n <= 3, `${n} pings in 6.2 s at a 3 s interval (ticks every 0.3 s); ${before} before`)
    })
    await check('stops on SIGTERM and keeps its state', async () => {
      m.child.kill('SIGTERM')
      assert.equal(await m.exited, 0)
      const s = JSON.parse(readFileSync(join(dir, 'state', 'state.json'), 'utf8'))
      assert.ok(s.lastDigestDate)
      assert.equal(s.outbox.length, 0)
    })
    await check('a restart repeats neither the start notice nor the digest', async () => {
      const before = posts().length
      m = start()
      assert.ok(await until(() => /monitor started/.test(m.log()), 5_000), m.log())
      await sleep(1_500)
      assert.equal(posts().length, before, posts().map((p) => p.headers.title).join(', '))
      m.child.kill('SIGTERM')
      await m.exited
    })
    await check('while ntfy fails, the heartbeat stops; it resumes once a message gets through', async () => {
      await rm(join(dir, 'state'), { recursive: true, force: true })
      fake.ntfyFails = true
      const pinged = pings().length
      m = start()
      assert.ok(await until(() => posts().length >= 1 && /heartbeat withheld/.test(m.log()), 5_000), m.log())
      await sleep(1_000)
      assert.equal(pings().length, pinged, 'pinged while ntfy was failing')
      fake.ntfyFails = false
      assert.ok(await until(() => pings().length > pinged, 10_000), 'the heartbeat did not resume')
      const titles = posts().map((p) => String(p.headers.title))
      assert.ok(titles.filter((t) => /monitor started/.test(t)).length >= 2, 'the failed message was not sent again')
    })
  } finally {
    if (m.child.exitCode === null) m.child.kill('SIGKILL')
    server.close()
    if (failures === 0) await rm(dir, { recursive: true, force: true })
    else console.log(`  state kept in ${dir}; exists: ${existsSync(dir)}`)
  }
}

run()
