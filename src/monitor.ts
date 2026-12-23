/**
 * E1 -- the early-warning monitor (plan, Section 6): `node dist/monitor.js`,
 * its own Compose service from the collector's image.
 *
 * Every incident of run 2 went on for days because nothing told a person. The
 * relay keeps 72 h, so within that a person can still recover everything;
 * after it, not. This process watches from outside the collector, so it keeps
 * working while the collector is stuck or restarting, and sends what it finds
 * to an ntfy topic:
 *
 *  1. the watermark age of each stream, escalating as the relay's 72 h run out
 *  2. whether the collector answers, and how often it restarts
 *  3. the disk: days until full, and the space left at the end of the phase
 *
 * plus a digest every morning at 08:00 Berlin time -- if it does not arrive,
 * the alert path itself is broken -- and a ping to an external dead-man's
 * switch every 5 min, sent only while publishing to ntfy works. A dead host, a
 * dead monitor and a dead ntfy all silence the pings, and the external service
 * sends the message.
 *
 * It reads the collector's /health, Postgres (a read-only session with a
 * statement timeout; only `sub_state`, `collection_gap` and the statistics
 * views), and statfs on the data volume. It keeps its state in a small JSON
 * file, so a restart neither repeats messages nor forgets alerts.
 */
import pg from 'pg'
import { mkdir, readFile, rename, statfs, writeFile } from 'fs/promises'
import { join } from 'path'
import {
  AlertState,
  CounterSample,
  DAY,
  DiskSample,
  Finding,
  GapRow,
  HOUR,
  MIN,
  Message,
  Phases,
  TableRows,
  Uptime,
  WatermarkTrack,
  advance,
  asciiHeader,
  collectorFinding,
  count,
  digestDue,
  diskFinding,
  dur,
  bytes,
  emptyTrack,
  formatDigest,
  growthPerDay,
  phaseAt,
  restartedBetween,
  rowsPerDay,
  scrub,
  trackWatermark,
  watermarkFinding,
} from './monitor/logic.js'

const { Pool } = pg

const log = (msg: string) => console.log(`[${new Date().toISOString()}] - ${msg}`)

const intEnv = (name: string, fallback: number): number => {
  const n = parseInt(process.env[name] ?? '', 10)
  return Number.isFinite(n) ? n : fallback
}

const timeEnv = (name: string, fallback: string): number => {
  const t = Date.parse(process.env[name] || fallback)
  if (Number.isFinite(t)) return t
  log(`${name} is not a date; using ${fallback}`)
  return Date.parse(fallback)
}

/** one line, no stack: fetch puts the reason (ECONNREFUSED, ENOTFOUND) in `cause` */
const describe = (err: unknown): string => {
  if (err instanceof Error) {
    const cause = (err as { cause?: { code?: string; message?: string } }).cause
    const code = (err as { code?: string }).code ?? cause?.code
    const message = cause?.message ?? err.message ?? err.name
    return code && !message.includes(code) ? `${code}: ${message}` : message
  }
  return String(err)
}

const config = {
  healthUrl: process.env.MONITOR_HEALTH_URL || 'http://collector:3000/health',
  diskPath: process.env.MONITOR_DISK_PATH || '/app/data',
  stateDir: process.env.MONITOR_STATE_DIR || '/app/monitor',
  ntfyUrl: (process.env.NTFY_URL || 'https://ntfy.sh').replace(/\/+$/, ''),
  ntfyTopic: process.env.NTFY_TOPIC || '',
  ntfyToken: process.env.NTFY_TOKEN || '',
  heartbeatUrl: process.env.HEALTHCHECKS_URL || '',
  tickMs: intEnv('MONITOR_TICK_MS', MIN),
  heartbeatMs: intEnv('MONITOR_HEARTBEAT_MS', 5 * MIN),
  digestHour: intEnv('MONITOR_DIGEST_HOUR', 8),
  retentionMs: intEnv('MONITOR_RELAY_RETENTION_HOURS', 72) * HOUR,
  alerts: { clearAfterMs: 10 * MIN, repeatMs: 6 * HOUR },
  // the collector's own variables, so the two cannot name different streams
  streams: [
    { name: 'repo', service: process.env.COLLECTOR_SUBSCRIPTION_ENDPOINT || 'wss://bsky.network' },
    { name: 'label', service: process.env.COLLECTOR_LABEL_SUBSCRIPTION_ENDPOINT || 'wss://mod.bsky.app' },
  ],
  phases: {
    phase1Start: timeEnv('COLLECTOR_PHASE1_START', '2027-01-01T00:00:00Z'),
    phase1End: timeEnv('COLLECTOR_PHASE1_END', '2027-04-01T00:00:00Z'),
    collectionEnd: timeEnv('COLLECTOR_COLLECTION_END', '2027-10-01T00:00:00Z'),
  } satisfies Phases,
}

/** the corpus tables, in the order the digest lists them */
const TABLES = ['post', 'post_deletion', 'media', 'engagement', 'engagement_deletion', 'account_event', 'label']

const connectionString = (): string => {
  if (process.env.COLLECTOR_POSTGRES_URL) return process.env.COLLECTOR_POSTGRES_URL
  const host = process.env.COLLECTOR_DB_HOST || 'localhost'
  const port = process.env.COLLECTOR_DB_PORT || '5432'
  const user = encodeURIComponent(process.env.COLLECTOR_DB_USER || 'collector')
  const password = encodeURIComponent(process.env.COLLECTOR_DB_PASSWORD || 'collector')
  const database = process.env.COLLECTOR_DB_DATABASE || 'collector-db'
  return `postgres://${user}:${password}@${host}:${port}/${database}`
}

// Read-only for the whole session, and every statement bounded: whatever the
// monitor asks, it cannot write, and it cannot become the slow query on the
// collector's database.
const pool = new Pool({
  connectionString: connectionString(),
  max: 2,
  connectionTimeoutMillis: 10_000,
  idleTimeoutMillis: 30_000,
  statement_timeout: 30_000,
  application_name: 'monitor',
  options: '-c default_transaction_read_only=on',
})
// a database that goes away must not take the monitor with it (as R1.3)
pool.on('connect', (client: { on: (e: string, f: () => void) => void }) => client.on('error', () => {}))
pool.on('error', () => {})

// --- state -----------------------------------------------------------------

type State = {
  v: 1
  alerts: Record<string, AlertState>
  watermarks: Record<string, WatermarkTrack>
  health: Uptime | null
  restarts: number[]
  unreachableSince: number | null
  disk: DiskSample[]
  counters: CounterSample[]
  lastDigestDate: string | null
  lastStartNoticeAt: number
  lastHeartbeatAt: number
  lastPublishOk: boolean
  outbox: Message[]
}

const freshState = (): State => ({
  v: 1,
  alerts: {},
  watermarks: {},
  health: null,
  restarts: [],
  unreachableSince: null,
  disk: [],
  counters: [],
  lastDigestDate: null,
  lastStartNoticeAt: 0,
  lastHeartbeatAt: 0,
  lastPublishOk: true,
  outbox: [],
})

const statePath = join(config.stateDir, 'state.json')
let state = freshState()
let saveWarned = false

const loadState = async (): Promise<void> => {
  try {
    const loaded = JSON.parse(await readFile(statePath, 'utf8'))
    if (loaded?.v === 1) state = { ...freshState(), ...loaded }
  } catch (err) {
    if ((err as { code?: string }).code !== 'ENOENT') {
      log(`could not read ${statePath}, starting with empty state: ${describe(err)}`)
    }
  }
}

/** atomically: a monitor killed mid-write must not lose its state */
const saveState = async (): Promise<void> => {
  try {
    await mkdir(config.stateDir, { recursive: true })
    await writeFile(`${statePath}.tmp`, JSON.stringify(state))
    await rename(`${statePath}.tmp`, statePath)
    saveWarned = false
  } catch (err) {
    if (!saveWarned) {
      saveWarned = true
      log(`could not save state to ${statePath}; it lives in memory until this works: ${describe(err)}`)
    }
  }
}

// --- delivery --------------------------------------------------------------

let lastPublishError: string | null = null

/** one POST to the topic (Section 6, Alert delivery) */
const publish = async (m: Message): Promise<boolean> => {
  if (!config.ntfyTopic) {
    if (lastPublishError !== 'no topic') log('NTFY_TOPIC is not set: messages go to this log only')
    lastPublishError = 'no topic'
    return false
  }
  try {
    const res = await fetch(`${config.ntfyUrl}/${config.ntfyTopic}`, {
      method: 'POST',
      body: scrub(m.body),
      headers: {
        Title: asciiHeader(scrub(`bsky collector: ${m.title}`)),
        Priority: String(m.priority),
        Tags: m.tags.join(','),
        ...(config.ntfyToken ? { Authorization: `Bearer ${config.ntfyToken}` } : {}),
      },
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    if (lastPublishError !== null) log('publishing to ntfy works again')
    lastPublishError = null
    return true
  } catch (err) {
    const reason = describe(err)
    if (reason !== lastPublishError) {
      log(`could not publish to ntfy (${reason}); retrying every tick, and the heartbeat pauses`)
    }
    lastPublishError = reason
    return false
  }
}

const enqueue = (m: Message): void => {
  log(`message [${m.priority}] ${m.title}: ${m.body.replace(/\n/g, ' | ')}`)
  state.outbox.push(m)
  // the oldest go first: a reminder of an alert matters less than what follows it
  while (state.outbox.length > 50) state.outbox.shift()
}

const flushOutbox = async (): Promise<void> => {
  while (state.outbox.length > 0) {
    const ok = await publish(state.outbox[0])
    state.lastPublishOk = ok
    if (!ok) return
    state.outbox.shift()
  }
}

/**
 * The dead-man's switch. Pinged from inside the tick, so a monitor whose tick
 * has wedged stops pinging too, and only while the last publish worked, so a
 * broken ntfy is reported by the external service's other channel (email).
 */
const heartbeat = async (now: number, summary: string): Promise<void> => {
  state.lastHeartbeatAt = now
  if (!config.heartbeatUrl) return
  if (!state.lastPublishOk) {
    log('heartbeat withheld: the last publish to ntfy failed')
    return
  }
  try {
    const res = await fetch(config.heartbeatUrl, {
      method: 'POST',
      body: scrub(summary),
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) log(`heartbeat: HTTP ${res.status}`)
  } catch (err) {
    log(`heartbeat failed: ${describe(err)}`)
  }
}

// --- reading ---------------------------------------------------------------

type Health = { body: any } | { error: string }

const fetchHealth = async (): Promise<Health> => {
  try {
    // 503 is an answer too: the collector is up and saying it is degraded
    const res = await fetch(config.healthUrl, { signal: AbortSignal.timeout(5_000) })
    const body: any = await res.json()
    if (typeof body?.uptimeSeconds !== 'number') return { error: `unexpected answer (HTTP ${res.status})` }
    return { body }
  } catch (err) {
    return { error: describe(err) }
  }
}

const readWatermarks = async (): Promise<Map<string, number | null>> => {
  const { rows } = await pool.query(
    'select service, "lastEventAt" from sub_state where service = any($1)',
    [config.streams.map((s) => s.service)],
  )
  return new Map(
    rows.map((r: { service: string; lastEventAt: Date | null }) => [
      r.service,
      r.lastEventAt ? r.lastEventAt.getTime() : null,
    ]),
  )
}

/**
 * Cumulative inserts per table, partitions summed into their parent. These
 * count attempted inserts, including those of a transaction that then failed,
 * which is close enough for a daily figure and costs nothing to read.
 */
const readCounters = async (now: number): Promise<CounterSample> => {
  const { rows } = await pool.query(`
    select coalesce(parent.relname, c.relname) as "table", sum(s.n_tup_ins)::bigint as n
    from pg_stat_user_tables s
    join pg_class c on c.oid = s.relid
    left join pg_inherits i on i.inhrelid = s.relid
    left join pg_class parent on parent.oid = i.inhparent
    group by 1`)
  const out: Record<string, number> = {}
  for (const r of rows as { table: string; n: string }[]) {
    if (TABLES.includes(r.table)) out[r.table] = Number(r.n)
  }
  return { at: now, rows: out }
}

const readGaps = async (): Promise<GapRow[]> => {
  const { rows } = await pool.query(`
    select reason, "startedAt", "endedAt" from collection_gap
    where "startedAt" >= now() - interval '24 hours' or "endedAt" is null
    order by "startedAt"`)
  return rows.map((r: { reason: string; startedAt: Date; endedAt: Date | null }) => ({
    reason: r.reason,
    startedAt: r.startedAt.getTime(),
    endedAt: r.endedAt ? r.endedAt.getTime() : null,
  }))
}

const readDbBytes = async (): Promise<number> => {
  const { rows } = await pool.query('select pg_database_size(current_database())::bigint as n')
  return Number(rows[0].n)
}

const readDisk = async (now: number): Promise<DiskSample> => {
  const fs = await statfs(config.diskPath)
  // bavail: what Postgres, which is not root, can still use (see spill.ts)
  return { at: now, free: fs.bavail * fs.bsize, total: fs.blocks * fs.bsize }
}

// --- the tick --------------------------------------------------------------

const startedAt = Date.now()

/** what /health and the database say about one stream, for its alert */
const contextFor = (service: string, health: Health, dbError: string | null): string[] => {
  const lines: string[] = []
  if ('error' in health) {
    lines.push(`The collector's /health does not answer (${health.error}).`)
  } else {
    const b = health.body
    if (b.startup) {
      lines.push(
        `The collector reports "${b.status}"` +
          (b.startup.step ? ` at ${b.startup.step}, attempt ${b.startup.attempts}` : '') +
          (b.startup.lastError ? `: ${b.startup.lastError}` : '') +
          '.',
      )
    }
    const s = (b.streams ?? []).find((x: { service?: string }) => x.service === service)
    if (s) {
      const flags = [s.connected ? 'connected' : 'NOT connected', `lag ${dur(s.effectiveLagMs ?? s.lagMs ?? 0)}`]
      if (s.dbUnavailable) flags.push('database unavailable')
      if (s.spillBelowFloor) flags.push('spill file at its disk floor')
      if (s.spilledRows > 0) flags.push(`${count(s.spilledRows)} rows spilled`)
      flags.push(`${s.reconnects} reconnects and ${s.stalls ?? 0} stalls since start`)
      lines.push(`Collector: ${flags.join(', ')}; up ${dur(b.uptimeSeconds * 1000)}.`)
    }
  }
  if (dbError) {
    lines.push(`The monitor cannot read the database either (${dbError}); the age counts from the last watermark it read.`)
  }
  return lines
}

const summaryLine = (ages: { name: string; ageMs: number | null }[], disk: DiskSample | null, health: Health): string =>
  [
    ages.map((a) => `${a.name} ${a.ageMs === null ? 'not read yet' : dur(a.ageMs)}`).join(', '),
    disk ? `disk ${bytes(disk.free)} free` : 'disk unknown',
    'error' in health ? 'collector not answering' : `collector ${health.body.status}`,
    `alerts: ${Object.keys(state.alerts).join(', ') || 'none'}`,
  ].join(' | ')

const tick = async (): Promise<void> => {
  const now = Date.now()
  const findings: Finding[] = []
  const phase = phaseAt(now, config.phases)

  // check 2: does the collector answer, and has it restarted
  const health = await fetchHealth()
  if ('body' in health) {
    const cur = { at: now, uptimeS: health.body.uptimeSeconds }
    if (restartedBetween(state.health, cur)) {
      state.restarts.push(now)
      log(`the collector restarted (up ${dur(cur.uptimeS * 1000)})`)
    }
    state.health = cur
    state.unreachableSince = null
  } else {
    state.unreachableSince ??= now
  }
  state.restarts = state.restarts.filter((t) => now - t < DAY)
  findings.push(
    collectorFinding({
      unreachableMs: state.unreachableSince === null ? null : now - state.unreachableSince,
      lastError: 'error' in health ? health.error : null,
      restartsLastHour: state.restarts.filter((t) => now - t < HOUR).length,
      status: 'body' in health ? health.body.status : null,
    }),
  )

  // check 1: the watermark of each stream
  let dbError: string | null = null
  let raws = new Map<string, number | null>()
  try {
    raws = await readWatermarks()
  } catch (err) {
    dbError = describe(err)
  }
  const ages: { name: string; ageMs: number | null }[] = []
  for (const stream of config.streams) {
    const track = trackWatermark(state.watermarks[stream.service] ?? emptyTrack(), raws.get(stream.service) ?? null, now)
    state.watermarks[stream.service] = track
    // never seen at all: count from when this process started looking
    const ageMs = now - (track.hw ?? startedAt)
    ages.push({ name: stream.name, ageMs: track.hw === null ? null : ageMs })
    findings.push(
      watermarkFinding({
        name: stream.name,
        hw: track.hw,
        ageMs,
        retentionMs: config.retentionMs,
        context: contextFor(stream.service, health, dbError),
      }),
    )
  }

  // check 3: the disk, sampled hourly for the growth rate
  let disk: DiskSample | null = null
  let diskFindingNow: Finding | null = null
  try {
    disk = await readDisk(now)
    const last = state.disk[state.disk.length - 1]
    if (!last || now - last.at >= HOUR - MIN) state.disk.push(disk)
    state.disk = state.disk.filter((s) => now - s.at <= 8 * DAY)
    diskFindingNow = diskFinding({ now, sample: disk, growth: growthPerDay(state.disk, disk), phase })
    findings.push(diskFindingNow)
    findings.push({ key: 'disk unmeasured', stage: 0, level: 'ok', title: 'disk measured again', body: '' })
  } catch (err) {
    findings.push({
      key: 'disk unmeasured',
      stage: 1,
      level: 'warn',
      title: 'disk space cannot be measured',
      body: `statfs on ${config.diskPath} failed: ${describe(err)}`,
    })
  }

  // hourly insert counters, for the digest's rows per table
  const lastCounters = state.counters[state.counters.length - 1]
  if (!dbError && (!lastCounters || now - lastCounters.at >= HOUR - MIN)) {
    try {
      state.counters.push(await readCounters(now))
    } catch (err) {
      log(`could not read insert counters: ${describe(err)}`)
    }
    state.counters = state.counters.filter((s) => now - s.at <= 8 * DAY + HOUR)
  }

  for (const f of findings) {
    const m = advance(state.alerts, f, now, config.alerts)
    if (m) enqueue(m)
  }

  const due = digestDue(now, state.lastDigestDate, config.digestHour)
  if (due) {
    enqueue(await digest(now, phase, ages, diskFindingNow, health, dbError))
    state.lastDigestDate = due
  }

  await flushOutbox()
  // half a tick early rather than a tick late
  if (now - state.lastHeartbeatAt >= config.heartbeatMs - config.tickMs / 2) {
    await heartbeat(now, summaryLine(ages, disk, health))
  }
  await saveState()
}

const digest = async (
  now: number,
  phase: ReturnType<typeof phaseAt>,
  ages: { name: string; ageMs: number | null }[],
  disk: Finding | null,
  health: Health,
  dbError: string | null,
): Promise<Message> => {
  let rows: TableRows[] | null = null
  let gaps: GapRow[] | null = null
  let dbBytes: number | null = null
  if (!dbError) {
    try {
      rows = rowsPerDay(state.counters, await readCounters(now), TABLES)
      gaps = await readGaps()
      dbBytes = await readDbBytes()
    } catch (err) {
      dbError = describe(err)
    }
  }
  const b = 'body' in health ? health.body : null
  return formatDigest({
    now,
    phase,
    watermarks: ages,
    rows,
    gaps,
    dbBytes,
    dbError,
    disk,
    collector: {
      reachable: b !== null,
      status: b?.status ?? null,
      uptimeS: b?.uptimeSeconds ?? null,
      restarts24h: state.restarts.length,
      dropped: typeof b?.drops?.total === 'number' ? b.drops.total : null,
      streams: (b?.streams ?? []).map((s: any) => ({
        name: String(s.name),
        reconnects: s.reconnects ?? 0,
        stalls: s.stalls ?? 0,
        deadLettered: s.deadLettered ?? 0,
        spilledRows: s.spilledRows ?? 0,
        spillRefused: s.spillRefused ?? 0,
      })),
    },
    active: Object.entries(state.alerts).map(([key, a]) => `${key} (${a.level})`),
    heartbeat: Boolean(config.heartbeatUrl),
  })
}

// --- main ------------------------------------------------------------------

const main = async () => {
  await loadState()
  log(
    `monitor started: ${config.healthUrl}, disk ${config.diskPath}, ` +
      `ntfy ${config.ntfyTopic ? config.ntfyUrl : 'NOT CONFIGURED'}, ` +
      `heartbeat ${config.heartbeatUrl ? 'configured' : 'NOT CONFIGURED'}`,
  )
  // one per hour at most, so a monitor in a restart loop cannot use up the
  // topic's daily allowance; the dead-man's switch reports a loop anyway
  if (Date.now() - state.lastStartNoticeAt > HOUR) {
    state.lastStartNoticeAt = Date.now()
    enqueue({
      title: 'monitor started',
      body:
        `Watching ${config.streams.map((s) => s.name).join(' and ')}, the collector's /health and the disk. ` +
        `Phase: ${phaseAt(Date.now(), config.phases).name}. ` +
        (config.heartbeatUrl ? 'Heartbeat configured.' : 'NO HEARTBEAT: set HEALTHCHECKS_URL.'),
      priority: 3,
      tags: ['eyes'],
    })
  }

  let running = false
  const run = async () => {
    if (running) return
    running = true
    try {
      await tick()
    } catch (err) {
      log(`tick failed: ${describe(err)}`)
    } finally {
      running = false
    }
  }
  await run()
  const timer = setInterval(() => void run(), config.tickMs)

  const stop = async (signal: string) => {
    log(`${signal} received, stopping`)
    clearInterval(timer)
    await saveState()
    await pool.end().catch(() => {})
    process.exit(0)
  }
  process.on('SIGTERM', () => void stop('SIGTERM'))
  process.on('SIGINT', () => void stop('SIGINT'))
}

// the monitor is the last thing that may die of a stray rejection
process.on('unhandledRejection', (reason) => log(`unhandled rejection: ${describe(reason)}`))

void main()
