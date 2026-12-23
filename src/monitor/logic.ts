/**
 * E1 -- what the early-warning monitor decides, without any of its I/O, so
 * that monitor-check.ts can drive every rule with a clock of its own.
 *
 * Neither this file nor src/monitor.ts imports anything from the collector's
 * code: a bug there must not also silence the thing that would report it.
 */

export const MIN = 60_000
export const HOUR = 60 * MIN
export const DAY = 24 * HOUR

export type Level = 'ok' | 'warn' | 'crit'

/** what one check found on this tick */
export type Finding = {
  key: string
  /** 0 is fine; higher is worse. What sends a message is a change of stage. */
  stage: number
  level: Level
  title: string
  body: string
  /** while critical, how often to send it again; default `repeatMs` */
  repeatMs?: number
}

export type AlertState = {
  stage: number
  level: Level
  lastSentAt: number
  /** since when the findings have been better than `stage`; null while not */
  lowerSince: number | null
}

export type Message = {
  title: string
  body: string
  priority: 1 | 2 | 3 | 4 | 5
  tags: string[]
}

export type AlertOptions = {
  /** how long a finding must stay better before that is announced */
  clearAfterMs: number
  /** how often a critical alert is sent again while it lasts */
  repeatMs: number
}

// critical at max priority, so the phone overrides Do Not Disturb; all-clears
// and the digest at the default
const PRIORITY: Record<Level, 3 | 4 | 5> = { ok: 3, warn: 4, crit: 5 }
const TAGS: Record<Level, string> = {
  ok: 'white_check_mark',
  warn: 'warning',
  crit: 'rotating_light',
}

const message = (f: Finding, level: Level, prefix = ''): Message => ({
  title: prefix + f.title,
  body: f.body,
  priority: PRIORITY[level],
  tags: [TAGS[level]],
})

/**
 * One message per change of state, never one per tick (Section 6):
 *
 *  - Worse: sent at once.
 *  - Better: only once the findings have stayed better for `clearAfterMs`, so
 *    a value sitting on a threshold does not send a pair of messages every
 *    minute; and then only if the level changed (the all-clear, or critical
 *    back to warning), not for every step down inside one level, so a stream
 *    catching up from a long outage sends one all-clear rather than a series.
 *  - Unchanged and critical: sent again every `repeatMs`.
 */
export const advance = (
  alerts: Record<string, AlertState>,
  f: Finding,
  now: number,
  opts: AlertOptions,
): Message | null => {
  const cur = alerts[f.key]
  if (f.stage > (cur?.stage ?? 0)) {
    alerts[f.key] = { stage: f.stage, level: f.level, lastSentAt: now, lowerSince: null }
    return message(f, f.level)
  }
  if (!cur) return null
  if (f.stage < cur.stage) {
    cur.lowerSince ??= now
    if (now - cur.lowerSince < opts.clearAfterMs) return null
    const levelChanged = f.level !== cur.level
    if (f.stage === 0) {
      delete alerts[f.key]
    } else {
      alerts[f.key] = {
        stage: f.stage,
        level: f.level,
        lastSentAt: levelChanged ? now : cur.lastSentAt,
        lowerSince: null,
      }
    }
    if (!levelChanged) return null
    return { ...message(f, f.level, f.stage === 0 ? 'OK: ' : 'better: '), priority: 3 }
  }
  cur.lowerSince = null
  if (cur.level === 'crit' && now - cur.lastSentAt >= (f.repeatMs ?? opts.repeatMs)) {
    cur.lastSentAt = now
    return message(f, 'crit', 'still: ')
  }
  return null
}

// --- check 1: the watermark ------------------------------------------------

/**
 * How far one stream's corpus is complete, as the monitor sees it.
 *
 * `sub_state."lastEventAt"` is the raw event time of the highest seq in the
 * last committed batch, and that is not monotonic: 0.4% of frames are
 * backdated, by up to days (a PDS replaying its history), so for one flush in
 * a few hundred it jumps back -- and a single reading taken then would page
 * someone that 48 h are left. A frame could also carry a time in the future,
 * which would make a stream that then stalls look current forever.
 *
 * So the monitor keeps a high-water mark. Each reading counts as at most the
 * moment that value was first seen: a normal value is slightly older than that
 * and counts as itself; a future one counts from when it appeared, and ages
 * from there while it stays; a backdated one is below the high-water mark and
 * changes nothing. A rewind of the stream does not lower the mark either,
 * which is right: replaying older events does not make the corpus less
 * complete.
 */
export type WatermarkTrack = {
  hw: number | null
  raw: number | null
  rawSeenAt: number | null
}

export const emptyTrack = (): WatermarkTrack => ({ hw: null, raw: null, rawSeenAt: null })

export const trackWatermark = (
  t: WatermarkTrack,
  raw: number | null,
  now: number,
): WatermarkTrack => {
  if (raw === null) return t
  const seenAt = raw === t.raw && t.rawSeenAt !== null ? t.rawSeenAt : now
  const value = Math.min(raw, seenAt)
  return { hw: t.hw === null ? value : Math.max(t.hw, value), raw, rawSeenAt: seenAt }
}

/**
 * The escalation for check 1. Every threshold past the first two is counted
 * back from the relay's retention, because that is what decides when a stuck
 * stream starts to cost data. Critical alerts repeat every 6 h, and hourly
 * from 24 h before the data starts to go -- also once it has started to go,
 * which is no time to slow down.
 */
export const watermarkFinding = (o: {
  name: string
  hw: number | null
  ageMs: number
  retentionMs: number
  context: string[]
}): Finding => {
  const r = o.retentionMs
  const thresholds = [15 * MIN, 2 * HOUR, r - 48 * HOUR, r - 24 * HOUR, r]
  for (let i = 1; i < thresholds.length; i++) {
    thresholds[i] = Math.max(thresholds[i], thresholds[i - 1])
  }
  const stage = thresholds.filter((t) => o.ageMs > t).length
  const left = r - o.ageMs
  const age = dur(o.ageMs)
  const title =
    stage >= 5
      ? `${o.name} watermark ${age} old: data is now being lost`
      : stage >= 3
        ? `${o.name} watermark ${age} old: about ${dur(left)} left before data is lost`
        : `${o.name} watermark ${age} old`

  const lines = [
    o.hw === null
      ? `The ${o.name} stream has no watermark yet.`
      : `The ${o.name} stream's data is complete up to ${stamp(o.hw)}, ${age} ago.`,
  ]
  if (stage === 1) lines.push('Usually a reconnect, which clears by itself.')
  if (stage >= 2) {
    lines.push(
      left > 0
        ? `The relay keeps about ${dur(r)}, so the oldest missing data leaves it in about ${dur(left)}.`
        : `The relay keeps about ${dur(r)}: everything older than that is gone from it, and more every minute.`,
    )
  }
  lines.push(...o.context)
  return {
    key: `watermark ${o.name}`,
    stage,
    level: stage === 0 ? 'ok' : stage === 1 ? 'warn' : 'crit',
    title,
    body: lines.join('\n'),
    repeatMs: stage >= 4 ? HOUR : undefined,
  }
}

// --- check 2: the collector ------------------------------------------------

export type Uptime = { at: number; uptimeS: number }

/**
 * The collector's uptime is shorter than the time since the last reading says
 * it should be. Both clocks are this host's, so the only slack needed is for
 * the request's own latency and the rounding to whole seconds.
 */
export const restartedBetween = (prev: Uptime | null, cur: Uptime): boolean =>
  prev !== null && cur.uptimeS < prev.uptimeS + (cur.at - prev.at) / 1000 - 10

export const collectorFinding = (o: {
  unreachableMs: number | null
  lastError: string | null
  restartsLastHour: number
  status: string | null
}): Finding => {
  const down = o.unreachableMs !== null && o.unreachableMs >= 5 * MIN
  const looping = o.restartsLastHour > 3
  const stage = down ? 2 : looping ? 1 : 0
  const title = down
    ? `collector not answering for ${dur(o.unreachableMs!)}`
    : looping
      ? `collector restarted ${o.restartsLastHour} times in the last hour`
      : `collector answering (${o.status ?? 'status unknown'})`
  const lines = [
    down
      ? `Its /health has not answered for ${dur(o.unreachableMs!)}: ${o.lastError ?? 'no answer'}. ` +
        'Check `docker compose ps` and `docker compose logs collector`.'
      : `Its /health answers with status "${o.status ?? 'unknown'}".`,
  ]
  if (o.restartsLastHour > 0) {
    lines.push(`It restarted ${o.restartsLastHour} time(s) in the last hour.`)
  }
  return { key: 'collector', stage, level: stage === 2 ? 'crit' : stage === 1 ? 'warn' : 'ok', title, body: lines.join('\n') }
}

// --- check 3: the disk -----------------------------------------------------

export type DiskSample = { at: number; free: number; total: number }

/**
 * Net growth per day: from the oldest sample in the window to now. Net, so
 * that space freed in the window counts, and over a week, so that one busy
 * day does not set the projection. None before `minSpanMs` of history.
 */
export const growthPerDay = (
  history: DiskSample[],
  now: DiskSample,
  windowMs = 7 * DAY,
  minSpanMs = 6 * HOUR,
): { perDay: number; spanMs: number } | null => {
  let oldest: DiskSample | null = null
  for (const s of history) {
    if (s.at < now.at - windowMs || s.at >= now.at) continue
    if (!oldest || s.at < oldest.at) oldest = s
  }
  if (!oldest || now.at - oldest.at < minSpanMs) return null
  const spanMs = now.at - oldest.at
  return { perDay: ((oldest.free - now.free) / spanMs) * DAY, spanMs }
}

export type Phase = 'burn-in' | 'phase 1' | 'phase 2' | 'ended'
export type Phases = { phase1Start: number; phase1End: number; collectionEnd: number }
export type PhaseInfo = {
  name: Phase
  /** when the current phase ends; null once the collection has ended */
  endsAt: number | null
  /** how far the disk is projected: the end of phase 1 from the burn-in on */
  projectTo: number | null
}

/**
 * By the wall clock. The collector switches by event time (P1), which can be
 * behind; for projecting the disk the difference does not matter.
 */
export const phaseAt = (now: number, p: Phases): PhaseInfo => {
  if (now < p.phase1Start) return { name: 'burn-in', endsAt: p.phase1Start, projectTo: p.phase1End }
  if (now < p.phase1End) return { name: 'phase 1', endsAt: p.phase1End, projectTo: p.phase1End }
  if (now < p.collectionEnd) return { name: 'phase 2', endsAt: p.collectionEnd, projectTo: p.collectionEnd }
  return { name: 'ended', endsAt: null, projectTo: null }
}

/**
 * Check 3: days until full at the 7-day rate, and the space projected to be
 * left at the end of the phase. The point is lead time -- weeks of it for
 * asking IT for more space, rather than a message on the day it runs out.
 */
export const diskFinding = (o: {
  now: number
  sample: DiskSample
  growth: { perDay: number; spanMs: number } | null
  phase: PhaseInfo
}): Finding => {
  const { free, total } = o.sample
  const rate = Math.max(0, o.growth?.perDay ?? 0)
  const daysToFull = rate > 0 ? free / rate : Infinity
  const until = o.phase.projectTo === null ? 0 : Math.max(0, o.phase.projectTo - o.now)
  const projected = free - (rate * until) / DAY
  const share = projected / total
  const need = Math.max(0, 0.15 * total - projected)
  const stage =
    share < 0.05 || daysToFull < 10 ? 2 : share < 0.15 || daysToFull < 30 ? 1 : 0
  const end = o.phase.projectTo === null ? null : day(o.phase.projectTo)

  const title =
    stage > 0 && daysToFull < 30
      ? `disk full in ${Math.floor(daysToFull)} days at the 7-day rate`
      : stage > 0 && end
        ? `disk: ${bytes(need)} more needed by ${end}`
        : `disk ${bytes(free)} free (${pct(free / total)})`
  const lines = [`${bytes(free)} free of ${bytes(total)} (${pct(free / total)}).`]
  lines.push(
    o.growth
      ? `Growing ${bytes(o.growth.perDay)}/day, measured over ${dur(o.growth.spanMs)}.`
      : 'Growth not measured yet (needs 6 h of samples); the projection assumes none.',
  )
  if (end) {
    lines.push(
      `At this rate: ${bytes(Math.max(0, projected))} (${pct(Math.max(0, share))}) free on ${end}, ` +
        `the end of ${o.phase.name === 'burn-in' ? 'phase 1' : o.phase.name}` +
        (Number.isFinite(daysToFull) ? `; full in ${Math.floor(daysToFull)} days.` : '.'),
    )
    if (need > 0) lines.push(`At this rate you need ${bytes(need)} more by ${end} to keep 15% free.`)
  }
  return { key: 'disk', stage, level: stage === 2 ? 'crit' : stage === 1 ? 'warn' : 'ok', title, body: lines.join('\n') }
}

// --- rows per table, for the digest ----------------------------------------

/** cumulative inserts per table (pg_stat_user_tables.n_tup_ins), sampled hourly */
export type CounterSample = { at: number; rows: Record<string, number> }

const nearest = (samples: CounterSample[], target: number, tolMs = 90 * MIN): CounterSample | null => {
  let best: CounterSample | null = null
  for (const s of samples) {
    if (Math.abs(s.at - target) > tolMs) continue
    if (!best || Math.abs(s.at - target) < Math.abs(best.at - target)) best = s
  }
  return best
}

const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

export type TableRows = { table: string; last: number | null; median: number | null; days: number }

/**
 * Rows in the last 24 h per table, against the median of the 24 h windows of
 * the 7 days before. From the counters rather than `count(*)`: counting one
 * day of `post` and `engagement` reads that day of the tables from disk, every
 * morning, on a VM with 7.8 GB of RAM (R0.4). The counters cost nothing; a
 * window over which they went backwards (statistics are reset when Postgres
 * recovers from a crash) is left out rather than shown as a negative.
 */
export const rowsPerDay = (
  history: CounterSample[],
  now: CounterSample,
  tables: string[],
  days = 7,
): TableRows[] => {
  const window = (end: CounterSample | null, table: string): number | null => {
    if (!end) return null
    const start = nearest(history, end.at - DAY)
    const a = start?.rows[table]
    const b = end.rows[table]
    if (a === undefined || b === undefined || b < a) return null
    return b - a
  }
  return tables.map((table) => {
    const before: number[] = []
    for (let d = 1; d <= days; d++) {
      const v = window(nearest(history, now.at - d * DAY), table)
      if (v !== null) before.push(v)
    }
    return { table, last: window(now, table), median: median(before), days: before.length }
  })
}

// --- the daily digest ------------------------------------------------------

export type GapRow = { reason: string; startedAt: number; endedAt: number | null }

export type DigestInput = {
  now: number
  phase: PhaseInfo
  /** ageMs is null for a stream whose watermark the monitor has never read */
  watermarks: { name: string; ageMs: number | null }[]
  /** null when the database could not be read */
  rows: TableRows[] | null
  gaps: GapRow[] | null
  dbBytes: number | null
  dbError: string | null
  disk: Finding | null
  collector: {
    reachable: boolean
    status: string | null
    uptimeS: number | null
    restarts24h: number
    dropped: number | null
    streams: {
      name: string
      reconnects: number
      stalls: number
      deadLettered: number
      spilledRows: number
      spillRefused: number
    }[]
  }
  active: string[]
  heartbeat: boolean
}

/** ntfy turns a message over 4,096 bytes into an attachment that ntfy.sh deletes after 3 h */
export const MAX_MESSAGE_BYTES = 4_000

/** what matters first, so that truncation, if it ever comes to that, cuts the least */
export const formatDigest = (d: DigestInput): Message => {
  const out: string[] = []
  if (!d.heartbeat) out.push('NO DEAD-MAN SWITCH: HEALTHCHECKS_URL is not set')
  const left = d.phase.endsAt === null ? '' : `, ${dur(d.phase.endsAt - d.now)} left (to ${stamp(d.phase.endsAt)})`
  out.push(`Phase: ${d.phase.name}${left}`)
  out.push(
    `Watermark: ${d.watermarks.map((w) => `${w.name} ${w.ageMs === null ? 'not read yet' : dur(w.ageMs)}`).join(', ')}`,
  )
  const shown = d.active.slice(0, 8)
  const more = d.active.length - shown.length
  out.push(
    d.active.length === 0
      ? 'Active alerts: none'
      : `Active alerts:\n  ${shown.join('\n  ')}${more > 0 ? `\n  and ${more} more` : ''}`,
  )
  if (d.disk) out.push(`Disk: ${d.disk.body.replace(/\n/g, ' ')}`)
  if (d.dbBytes !== null) out.push(`Postgres: ${bytes(d.dbBytes)}`)

  if (d.rows) {
    out.push('Rows, last 24 h (median of the 7 days before):')
    for (const r of d.rows) {
      const med = r.median === null ? 'no history yet' : `${count(r.median)}${r.days < 7 ? ` over ${r.days} d` : ''}`
      out.push(`  ${r.table} ${r.last === null ? 'n/a' : count(r.last)} (${med})`)
    }
  } else {
    out.push(`Rows: database not readable from the monitor (${d.dbError ?? 'unknown error'})`)
  }

  if (d.gaps) {
    const length = (g: GapRow) => (g.endedAt ?? d.now) - g.startedAt
    // by reason, with the longest: a reconnect loop can open hundreds
    const summary = (gaps: GapRow[]) => {
      const byReason = new Map<string, number>()
      for (const g of gaps) byReason.set(g.reason, (byReason.get(g.reason) ?? 0) + 1)
      const longest = gaps.reduce((m, g) => Math.max(m, length(g)), 0)
      return `${gaps.length} (${[...byReason].map(([r, n]) => `${r} ${n}`).join(', ')}), longest ${dur(longest)}`
    }
    const opened = d.gaps.filter((g) => g.startedAt >= d.now - DAY)
    const open = d.gaps.filter((g) => g.endedAt === null)
    out.push(`Gaps opened in the last 24 h: ${opened.length === 0 ? 'none' : summary(opened)}`)
    if (open.length > 0) out.push(`Gaps open now: ${summary(open)}`)
  }

  const c = d.collector
  out.push(
    c.reachable
      ? `Collector: ${c.status ?? 'unknown'}, up ${dur((c.uptimeS ?? 0) * 1000)}; ${c.restarts24h} restart(s) in 24 h`
      : `Collector: NOT answering; ${c.restarts24h} restart(s) in 24 h`,
  )
  for (const s of c.streams) {
    const extra = [
      s.deadLettered > 0 ? `${s.deadLettered} dead-lettered` : '',
      s.spilledRows > 0 ? `${count(s.spilledRows)} rows spilled` : '',
      s.spillRefused > 0 ? `${s.spillRefused} spills refused at the disk floor` : '',
    ].filter(Boolean)
    out.push(`  ${s.name}: ${s.reconnects} reconnects, ${s.stalls} stalls${extra.length ? ', ' + extra.join(', ') : ''} since start`)
  }
  if (c.dropped !== null) out.push(`  dropped records since start: ${c.dropped}`)

  return {
    title: `daily digest: ${d.phase.name}, ${d.active.length === 0 ? 'all clear' : `${d.active.length} active alert(s)`}`,
    body: truncate(out.join('\n'), MAX_MESSAGE_BYTES),
    priority: 3,
    tags: ['newspaper'],
  }
}

// --- delivery --------------------------------------------------------------

/**
 * Messages carry operational numbers only (Section 6, Privacy). Nothing the
 * monitor writes itself names an account or a record, but error text passed on
 * from the collector might, so DIDs and at:// URIs are cut out of everything.
 */
export const scrub = (s: string): string =>
  s
    .replace(/did:[a-z]+:[A-Za-z0-9._:%-]+/g, '[did]')
    .replace(/at:\/\/\S+/g, '[uri]')

/** HTTP header values have to be plain ASCII */
export const asciiHeader = (s: string): string => s.replace(/[^\x20-\x7e]/g, '?')

export const truncate = (s: string, maxBytes: number): string => {
  if (Buffer.byteLength(s) <= maxBytes) return s
  let cut = s.slice(0, maxBytes)
  while (Buffer.byteLength(cut) > maxBytes - 20) cut = cut.slice(0, -50)
  return `${cut}\n[truncated]`
}

const berlin = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Berlin',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  hourCycle: 'h23',
})

/** the Berlin date and hour, daylight saving time included */
export const berlinDay = (now: number): { date: string; hour: number } => {
  const p = Object.fromEntries(berlin.formatToParts(now).map((x) => [x.type, x.value]))
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) }
}

/** the Berlin date of a digest that is due now, or null */
export const digestDue = (now: number, lastDate: string | null, atHour: number): string | null => {
  const { date, hour } = berlinDay(now)
  return hour >= atHour && date !== lastDate ? date : null
}

// --- formatting ------------------------------------------------------------

const MiB = 1024 ** 2
const GiB = 1024 ** 3
const TiB = 1024 ** 4

export const dur = (ms: number): string => {
  const s = Math.max(0, ms) / 1000
  if (s < 90) return `${Math.round(s)} s`
  if (s < 90 * 60) return `${Math.round(s / 60)} min`
  if (s < 96 * 3600) return `${(s / 3600).toFixed(1)} h`
  return `${(s / 86400).toFixed(1)} d`
}

export const bytes = (n: number): string =>
  Math.abs(n) >= TiB
    ? `${(n / TiB).toFixed(2)} TiB`
    : Math.abs(n) >= GiB
      ? `${(n / GiB).toFixed(Math.abs(n) >= 100 * GiB ? 0 : 1)} GiB`
      : `${Math.round(n / MiB)} MiB`

export const count = (n: number): string =>
  n >= 1e6 ? `${(n / 1e6).toFixed(2)} M` : n >= 1e4 ? `${(n / 1e3).toFixed(1)} k` : String(Math.round(n))

const pct = (share: number): string => `${Math.round(share * 100)}%`

/** e.g. "1 Apr 2027" */
export const day = (ms: number): string =>
  new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })

/** e.g. "2026-12-24 08:00 UTC" */
export const stamp = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`
