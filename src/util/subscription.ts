import { Subscription } from '@atproto/xrpc-server'
import { cborToLexRecord, readCar } from '@atproto/repo'
import { BlobRef } from '@atproto/lexicon'
import { ids, lexicons } from '../lexicon/lexicons.js'
import { Record as PostRecord } from '../lexicon/types/app/bsky/feed/post.js'
import { Record as RepostRecord } from '../lexicon/types/app/bsky/feed/repost.js'
import { Record as LikeRecord } from '../lexicon/types/app/bsky/feed/like.js'
import { Commit } from '../lexicon/types/com/atproto/sync/subscribeRepos.js'
import { Database } from '../db/index.js'
import { BatchSpec, BatchWriter, Filler, WriterOptions } from './batchWriter.js'
import { backoffDelay, envInt, log, logError, wait } from './common.js'
import { DeadLetter, DeadLetterWriter } from './deadLetter.js'
import { dropReason, recordDrop, recordRecovery } from './drops.js'
import { Gap, GapRecorder } from './gaps.js'
import { FallbackLadder, LadderName, LadderOptions } from './ladder.js'
import { SpillWriter, spillFloorBytes } from './spill.js'

export type StreamStats = {
  name: string
  service: string
  connected: boolean
  eventsSeen: number
  rowsWritten: number
  flushErrors: number
  reconnects: number
  bufferDepth: number
  /** how far behind the stream is, in ms, from the event's own timestamp */
  lagMs: number | null
  lastEventAt: number | null
  lastFlushAt: number | null
  committedSeq: number | null
  /** current fallback-ladder rung; 'normal' when nothing is being shed */
  mode: LadderName
  /** rows written to the spill file rather than to Postgres */
  spilledRows: number
  /**
   * R2.2a: the most recent spill write was refused because free space is below
   * `COLLECTOR_SPILL_FLOOR_GB`. Together with `dbUnavailable`, nothing is being
   * saved, and the stream is relying on the relay's 72 h.
   */
  spillBelowFloor: boolean
  /** batches the spill file refused because of the floor, since startup */
  spillRefused: number
  /** free space the most recent spill write found; null before the first */
  spillFreeBytes: number | null
  dbUnavailable: boolean
  /** events kept whole in the dead-letter file, all or part of them not stored */
  deadLettered: number
  /** the same, but kept without their blocks (budget used up) or not kept at all */
  deadLetterLost: number
  /** connections dropped by the stall watchdog (R1.2); part of `reconnects` */
  stalls: number
  /** times the stream's loop ended other than by stop() and was started again (R1.3) */
  loopRestarts: number
  openGaps: { reason: string; startedAt: string; detail: string | null }[]
}

export type StreamOptions<B> = {
  name: string
  method: string
  spec: BatchSpec<B>
  writer?: WriterOptions
  /** absent means this stream sheds nothing and never spills pre-emptively */
  ladder?: LadderOptions
  /** where the disk fallback writes; null disables it */
  dataDir?: string | null
}

/**
 * Shared machinery for the repo and label streams: cursor handling, batched
 * writes with backpressure, lag measurement, gap recording, the fallback ladder
 * and graceful shutdown.
 */
export abstract class StreamSubscriptionBase<Evt, Buf> {
  protected writer: BatchWriter<Buf>
  public readonly name: string
  public readonly method: string
  public readonly ladder: FallbackLadder | null

  /** aborted once, by stop(); every connection's own signal follows it */
  private ac = new AbortController()
  private stopped = false
  private running: Promise<void> | null = null

  // R1.2 -- the stall watchdog. See checkStall().
  /** the connection being read, so the watchdog can drop it */
  private conn: AbortController | null = null
  /**
   * When the loop began waiting for the next frame. Null while an event is
   * being handled and between connections, so time spent on backpressure or on
   * a database that is down never counts as silence.
   */
  private waitingSince: number | null = null
  private framesOnConnection = 0
  private stalls = 0
  private stallTimeoutMs = 60_000
  private stallTimer: NodeJS.Timeout | null = null
  private loopRestarts = 0

  private connected = false
  private eventsSeen = 0
  private reconnects = 0
  private lagMs: number | null = null
  private lastEventAt: number | null = null
  /** newest event timestamp seen on the current connection -- see handle() */
  private newestEventTime: number | null = null

  private gaps: GapRecorder
  /** the gap covering the interval since the stream last received anything */
  private resumeGap: Gap | null = null
  /** the gap covering the current degraded rung, if any */
  private degradedGap: Gap | null = null
  /** the gap covering the current stretch of unwritable database, if any */
  private dbGap: Gap | null = null
  private ladderTimer: NodeJS.Timeout | null = null
  private readonly dataDir: string | null
  /** init() is retried until the database answers; the files are set up once */
  private filesReady = false

  private deadLetters: DeadLetterWriter | null = null
  private deadLettered = 0
  private deadLetterLost = 0
  /** reasons already logged, so a failure that repeats is counted, not logged */
  private deadLetterReasons = new Set<string>()

  constructor(
    public db: Database,
    public service: string,
    opts: StreamOptions<Buf>,
  ) {
    this.name = opts.name
    this.method = opts.method
    this.dataDir = opts.dataDir ?? null
    this.gaps = new GapRecorder(db, service)
    this.ladder = opts.ladder
      ? new FallbackLadder({
          ...opts.ladder,
          onChange: (change) => this.onLadderChange(change),
        })
      : null
    this.writer = new BatchWriter(db, service, opts.spec, {
      probeIntervalMs: envInt('COLLECTOR_DB_PROBE_MS', 30_000),
      ...opts.writer,
      // Lag alone. Whether the database is down is the writer's own call (R1.5):
      // the ladder learns it from the writer one tick later, and asking it
      // would keep batches going to disk for that tick after the database is
      // back.
      shouldSpill: () => this.ladder?.lagName === 'spill',
    })
  }

  /**
   * The frames of one connection. A fresh `Subscription` every time, bound to
   * that connection's own signal, so the stall watchdog can end exactly this
   * connection -- a pending handshake included -- without stopping the stream.
   * Overridden by the checks to stand in for the relay.
   */
  protected openStream(signal: AbortSignal): AsyncIterable<Evt> {
    return new Subscription<Evt>({
      service: this.service,
      method: this.method,
      signal,
      // called again on every (re)connect, so the stream always resumes from
      // the last durably committed cursor
      getParams: () => this.getCursor(),
      // the ws keepalive reconnects on network errors by itself, with its own
      // exponential backoff -- count those too, or the metric hides them
      onReconnectError: (err, n) => {
        this.connected = false
        this.reconnects++
        logError(`${this.name} subscription reconnecting (attempt ${n})`, err)
      },
      validate: (value: unknown) => {
        // A frame that fails validation is still a frame: the connection is
        // alive, and the watchdog must not drop it for being silent.
        this.frameArrived()
        try {
          return lexicons.assertValidXrpcMessage<Evt>(this.method, value)
        } catch (err) {
          // Some PDSes emit a `since` outside the base32-sortable alphabet a
          // TID is built from. `since` is nullable in the lexicon and read
          // nowhere in the collector, so failing the frame over it discards
          // every record in the commit because of a field nothing consumes.
          const recovered = retryWithoutSince<Evt>(this.method, value)
          if (recovered !== undefined) {
            if (recordRecovery(`${this.name} frame: Message/since is not a valid TID`)) {
              log(`${this.name} admitting frames whose since is not a valid TID`)
            }
            return recovered
          }
          // A6: counted, and logged only the first time each distinct reason is
          // seen. A frame type the vendored lexicon does not know arrives on
          // every frame, so logging each one would flood the log at exactly the
          // moment it needs to stay readable; the periodic totals carry volume.
          if (recordDrop(dropReason(`${this.name} frame`, err))) {
            logError(`${this.name} subscription skipped invalid message`, err)
          }
        }
      },
    })
  }

  /** turn one event into a synchronous buffer fill, or null if it carries nothing to store */
  protected abstract prepare(evt: Evt): Promise<Filler<Buf> | null>

  /** event timestamp in ms, used for the lag metric */
  protected abstract eventTime(evt: Evt): number | null

  /**
   * Frames that carry no sequence number but do say something about coverage.
   * Only `subscribeRepos` has any -- `#info` -- so the default is none.
   */
  protected info(_evt: Evt): { name: string; message?: string } | null {
    return null
  }

  /**
   * Everything that has to happen before the first frame: the disk fallback,
   * and the gap covering however long this stream was not running.
   *
   * Rejects while the database cannot be read, having changed nothing that a
   * second call would repeat, so the caller retries it until it resolves (R1.3).
   */
  async init(): Promise<void> {
    if (this.dataDir && !this.filesReady) {
      this.filesReady = true
      this.writer.spill = await SpillWriter.create(this.dataDir, this.service, {
        floorBytes: spillFloorBytes(),
      })
      this.deadLetters = await DeadLetterWriter.create(
        this.dataDir,
        this.service,
        envInt('COLLECTOR_DEADLETTER_MAX_BYTES_PER_DAY', 1024 ** 3),
      )
    }

    const state = await this.readSubState()
    await this.gaps.closeOrphans(state?.lastEventAt ?? null)

    if (!state) {
      log(`${this.name} subscription starting at the live head (no cursor yet)`)
      return
    }
    if (state.lastEventAt === null) {
      log(
        `${this.name} subscription has a cursor but no watermark, so the ` +
          `interval it was down cannot be bounded; no gap recorded`,
      )
      return
    }
    // Closed by the first event that arrives. Both bounds are event times, so a
    // cursor replay that worked closes this as a near-zero interval and one that
    // did not closes it as the real hole -- without this code having to know
    // which happened.
    this.resumeGap = this.gaps.openGap('restart', state.lastEventAt, {
      detail: `collector restarted; resuming from cursor ${state.cursor}`,
    })
  }

  run(subscriptionReconnectDelay: number): Promise<void> {
    // Runs whether or not this stream has a ladder: the database being
    // unwritable is a condition every stream can be in, and it is recorded the
    // same way for all of them.
    const interval = envInt('COLLECTOR_LADDER_INTERVAL_MS', 5_000)
    this.ladderTimer = setInterval(() => {
      // Pure lagMs rather than the health endpoint's effective lag: while the
      // stream is disconnected the effective value grows on its own, which
      // would escalate the ladder over an outage during which nothing is
      // arriving to shed. On reconnect the real lag shows up within one tick.
      this.ladder?.update(this.lagMs ?? 0, this.writer.dbUnavailable)
      this.trackDbAvailability()
    }, interval)
    this.ladderTimer.unref()

    this.stallTimeoutMs = envInt('COLLECTOR_STALL_TIMEOUT_MS', 60_000)
    this.stallTimer = setInterval(
      () => this.checkStall(),
      Math.max(10, Math.min(5_000, Math.floor(this.stallTimeoutMs / 4))),
    )
    this.stallTimer.unref()

    this.running = this.supervise(subscriptionReconnectDelay)
    return this.running
  }

  /**
   * R1.3 -- loop() returns only on stop(). If it ends any other way, start it
   * again from the committed cursor, inside the process: a stream that has
   * quietly stopped next to one that is still running looks alive to everything
   * but the watermark. Only an exception outside the per-connection `try` gets
   * here, so this is a guard against bugs, not a path the relay can trigger.
   */
  private async supervise(subscriptionReconnectDelay: number): Promise<void> {
    const ceilingMs = envInt('COLLECTOR_RECONNECT_MAX_DELAY_MS', 300_000)
    const stableMs = envInt('COLLECTOR_RECONNECT_STABLE_MS', 60_000)
    let attempt = 0
    while (!this.stopped) {
      const startedAt = Date.now()
      try {
        await this.loop(subscriptionReconnectDelay)
        if (this.stopped) break
        logError(`${this.name} subscription loop ended unexpectedly; restarting it`)
      } catch (err) {
        if (this.stopped) break
        logError(`${this.name} subscription loop failed; restarting it`, err)
      }
      this.loopRestarts++
      this.connected = false
      // as after any disconnect: the cursor first, then the gap from it
      try {
        await this.writer.flush()
        this.openResumeGap('disconnected', 'subscription loop restarted')
      } catch (err) {
        logError(`${this.name}: could not record the restart of its loop`, err)
      }
      if (Date.now() - startedAt >= stableMs) attempt = 0
      attempt++
      await wait(
        backoffDelay(attempt, subscriptionReconnectDelay, ceilingMs),
        this.ac.signal,
      )
    }
  }

  /**
   * R1.2 -- drop a connection that has gone silent, and let loop() open a new
   * one from the committed cursor.
   *
   * The repo stream froze twice in run 2 (29 Sep for 15.5 days, 11 Nov for
   * 65 h) while the process, the label stream and /health stayed up. The
   * websocket client's own heartbeat only starts once the handshake completes,
   * so a handshake that never finishes waits forever; and a connection that is
   * open but delivers nothing is just as stuck. Both look the same from here:
   * no frame for `COLLECTOR_STALL_TIMEOUT_MS`. In normal operation neither
   * stream comes near that: over 34,000 logged minutes of run 2, the label
   * stream, the sparser of the two, never went more than 25 s without an event.
   *
   * Only silence while the loop is actually waiting for a frame counts. While
   * an event is being handled -- the writer applying backpressure, or a
   * database that is down -- the stream is not reading, so it cannot hear
   * anything, and the clock is stopped. That is the mistake of the 17 Nov
   * watchdog, which exited the process because the cursor stopped moving while
   * the database was down and the collector was saving every row to disk
   * (L1c). This one never looks at the cursor, and never ends the process.
   */
  private checkStall(now = Date.now()): void {
    const since = this.waitingSince
    const conn = this.conn
    if (since === null || !conn || conn.signal.aborted) return
    const silentMs = now - since
    if (silentMs < this.stallTimeoutMs) return
    this.stalls++
    // "connection" is one Subscription, which may have redialled internally
    const what =
      this.framesOnConnection === 0
        ? 'and none since connecting (a handshake that never completed, or a relay that sent nothing)'
        : `after ${this.framesOnConnection} earlier frame(s) on this connection`
    logError(
      `${this.name} subscription: no frame for ${(silentMs / 1000).toFixed(1)}s ` +
        `${what}; dropping the connection and reconnecting`,
    )
    conn.abort(new StreamStalled(silentMs))
  }

  /** called for every frame, including those that fail validation */
  private frameArrived(): void {
    this.framesOnConnection++
    if (this.waitingSince !== null) this.waitingSince = Date.now()
  }

  /**
   * The stream's own clock: the event time it has reached, not the wall clock.
   *
   * Every bound in `collection_gap` has to be in this, because the hole a gap
   * describes is a hole in `indexedAt`, and `indexedAt` comes from the event.
   * The two agree to within a few seconds while the stream is current and
   * diverge by exactly the lag when it is not -- which is precisely when gaps
   * get written. A real run recorded a shed_reposts window as 04:08:13-04:11:13
   * while the hole in `engagement` ran 04:01:45-04:11:09: an analyst joining the
   * gap table against the data would have looked in almost the wrong window.
   */
  private get eventNow(): number {
    return this.newestEventTime ?? Date.now()
  }

  /**
   * Open a gap for as long as batches are going to the spill file instead of to
   * Postgres. Kept separate from the ladder's own transitions: if lag is holding
   * the stream on rung 3 anyway, the ladder never changes rung when the database
   * fails or recovers, and this window would otherwise be invisible at one end
   * and never closed at the other.
   */
  private trackDbAvailability(): void {
    const down = this.writer.dbUnavailable
    if (down && !this.dbGap) {
      this.dbGap = this.gaps.openGap('db_unavailable', this.eventNow, {
        detail: 'batches are being written to the spill file',
        streams: this.ladder?.streams ?? null,
      })
    } else if (!down && this.dbGap) {
      this.gaps.closeGap(
        this.dbGap,
        this.eventNow,
        `run \`node dist/backfill.js\` to reconcile ${this.writer.spilledRows} spilled rows`,
      )
      this.dbGap = null
    }
  }

  private async loop(subscriptionReconnectDelay: number): Promise<void> {
    const ceilingMs = envInt('COLLECTOR_RECONNECT_MAX_DELAY_MS', 300_000)
    // how long a connection has to survive before it counts as evidence that
    // the endpoint is healthy again
    const stableMs = envInt('COLLECTOR_RECONNECT_STABLE_MS', 60_000)
    let attempt = 0

    while (!this.stopped) {
      let connectedAt: number | null = null
      // One controller per connection, following stop(): the watchdog aborts
      // this one, stop() aborts all of them.
      const conn = new AbortController()
      this.ac.signal.addEventListener('abort', () => conn.abort(this.ac.signal.reason), {
        once: true,
        signal: conn.signal,
      })
      this.conn = conn
      this.framesOnConnection = 0
      let events: AsyncIterator<Evt> | null = null
      try {
        // inside the try: a connection that cannot even be created is a
        // failed connection like any other, not the end of the loop
        events = this.openStream(conn.signal)[Symbol.asyncIterator]()
        for (;;) {
          this.waitingSince = Date.now()
          // Raced against the abort rather than trusted to end on it: a
          // connection that hung is exactly the one whose teardown may hang too,
          // and the loop must not wait on it.
          const next = await untilAborted(events.next(), conn.signal)
          this.waitingSince = null
          if (next.done) break
          const evt = next.value
          if (connectedAt === null) {
            connectedAt = Date.now()
            this.newestEventTime = null
          }
          this.connected = true
          await this.handle(evt)
          if (this.stopped) break
          if (this.writer.needsReset) {
            this.writer.reset()
            throw new Error(
              'batch write failed; resubscribing from last committed cursor',
            )
          }
        }
      } catch (err) {
        if (!this.stopped) {
          this.reconnects++
          // checkStall() has already said why
          if (!(err instanceof StreamStalled)) {
            logError(`${this.name} subscription errored`, err)
          }
        }
      } finally {
        this.waitingSince = null
        this.conn = null
        // Ends the socket whatever state it is in. return() is not awaited, for
        // the same reason as above; it only lets the iterator clean up.
        conn.abort()
        events?.return?.(undefined)?.catch(() => {})
      }
      this.connected = false
      if (this.stopped) break

      // Flush before opening the gap, so its start is the watermark the cursor
      // actually reached rather than one up to a flush interval short of it.
      await this.writer.flush()
      this.openResumeGap('disconnected', 'stream disconnected')

      // Reset only after a connection that actually held. Resetting on the
      // first frame instead would let a flapping endpoint -- connect, one
      // frame, drop -- retry at the base delay forever.
      if (connectedAt !== null && Date.now() - connectedAt >= stableMs) {
        attempt = 0
      }
      attempt++

      const delay = backoffDelay(attempt, subscriptionReconnectDelay, ceilingMs)
      log(
        `${this.name} subscription reconnecting in ${(delay / 1000).toFixed(1)}s (attempt ${attempt})`,
      )
      // B13: abort-aware, so a SIGTERM arriving during a five-minute backoff
      // does not outlast the shutdown timer and take the buffer with it.
      await wait(delay, this.ac.signal)
      if (this.stopped) break
    }
  }

  private async handle(evt: Evt): Promise<void> {
    const info = this.info(evt)
    if (info) {
      this.handleInfo(info)
      return
    }

    const seq = seqOf(evt)
    // frames without a sequence number carry no position to record
    if (seq === null) return

    this.eventsSeen++
    this.lastEventAt = Date.now()
    // Lag is measured against the newest event seen, not the last one. Frames
    // are not delivered in timestamp order: a PDS coming back online replays
    // days of history into an otherwise current stream, and 0.4% of frames in a
    // live sample were over a minute old, the oldest by 8.8 days. Taking the
    // last event's age let any one of those read as days of lag, which is the
    // signal the health check and the Part D ladder are supposed to act on.
    //
    // The newest time is per-connection: after a reconnect the stream may be
    // genuinely behind, and a value carried over from before would hide it.
    const time = this.eventTime(evt)
    if (
      time !== null &&
      time <= Date.now() + MAX_CLOCK_AHEAD_MS &&
      (this.newestEventTime === null || time > this.newestEventTime)
    ) {
      this.newestEventTime = time
    }
    if (this.newestEventTime !== null) {
      this.lagMs = Date.now() - this.newestEventTime
    }

    if (this.resumeGap) {
      this.gaps.closeGap(this.resumeGap, time ?? Date.now())
      this.resumeGap = null
    }

    // R1.1: an event that cannot be prepared is set aside, never retried. Letting
    // the exception out ended the connection, the resubscribe started from the
    // committed cursor -- which is before this event -- and the same event failed
    // again, forever (September, November). Only a failed database write may
    // rewind the stream now; that is the `needsReset` path in loop().
    let fill: Filler<Buf> | null = null
    try {
      fill = await this.prepare(evt)
    } catch (err) {
      await this.deadLetter(evt, err)
    }
    // still recorded even when there is nothing to store, so the cursor keeps up
    await this.writer.add(fill ?? noop, seq, time)
  }

  /**
   * Keep a copy of an event that could not be processed, so the cursor can move
   * past it without losing it. `failedOps` is for an event whose other records
   * were still stored -- see getOpsByType.
   */
  protected async deadLetter(
    evt: Evt,
    err: unknown,
    failedOps?: DeadLetter['failedOps'],
  ): Promise<void> {
    const seq = seqOf(evt)
    const result = this.deadLetters
      ? await this.deadLetters.write({
          stream: this.name,
          seq,
          error: err,
          failedOps,
          event: evt,
        })
      : 'failed'
    if (result === 'kept') this.deadLettered++
    else this.deadLetterLost++

    const reason = dropReason(`${this.name} event`, err)
    if (!this.deadLetterReasons.has(reason) && this.deadLetterReasons.size < 64) {
      this.deadLetterReasons.add(reason)
      const what = failedOps
        ? `${failedOps.length} record(s) in ${this.name} event ${seq} could not be ` +
          `decoded; the rest of the event was stored`
        : `${this.name} event ${seq} could not be processed and was skipped`
      const kept =
        result === 'kept'
          ? 'the event is kept in the dead-letter file'
          : result === 'truncated'
            ? 'the event is kept WITHOUT its blocks: the dead-letter budget is used up'
            : 'the event is NOT kept: the dead-letter file is unavailable'
      logError(
        `${what}; ${kept}. Later events failing the same way are only counted. ${reason}`,
      )
    }
  }

  /**
   * `#info` is how the relay says the requested cursor was outside its
   * retention and the stream was moved forward to whatever it still had. That
   * is the one case in this file where data is definitely, unrecoverably
   * missing, so it is reclassified rather than merely logged.
   */
  private handleInfo(info: { name: string; message?: string }): void {
    const detail = `relay reported ${info.name}${info.message ? `: ${info.message}` : ''}`
    if (info.name !== 'OutdatedCursor') {
      log(`${this.name} subscription: ${detail}`)
      return
    }
    logError(`${this.name} subscription: ${detail}`)
    if (this.resumeGap) {
      this.gaps.reclassify(this.resumeGap, 'cursor_expired', detail)
    } else {
      this.resumeGap = this.gaps.openGap(
        'cursor_expired',
        this.writer.committedEventAt ?? Date.now(),
        { detail },
      )
    }
  }

  private openResumeGap(
    reason: 'restart' | 'disconnected',
    detail: string,
  ): void {
    if (this.resumeGap) return
    const startedAt =
      this.writer.committedEventAt ?? this.newestEventTime ?? Date.now()
    this.resumeGap = this.gaps.openGap(reason, startedAt, { detail })
  }

  /**
   * One `degraded` row per rung, so the `streams` array on each row is exactly
   * what was being collected for that interval -- which is the sentence the
   * methods section has to be able to write.
   */
  private onLadderChange(change: {
    to: LadderName
    lagMs: number
    streams: string[]
  }): void {
    // event time, not wall clock -- see eventNow. At the moment a rung changes
    // the two are `lagMs` apart, which for a shed decision is minutes.
    const at = this.eventNow
    if (this.degradedGap) {
      this.gaps.closeGap(this.degradedGap, at)
      this.degradedGap = null
    }
    if (change.to === 'normal') return
    this.degradedGap = this.gaps.openGap('degraded', at, {
      detail: `${change.to} (lag ${(change.lagMs / 1000).toFixed(1)}s)`,
      streams: change.streams,
    })
  }

  /** stop consuming, flush what is buffered, persist the cursor */
  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    this.ac.abort()
    if (this.ladderTimer) {
      clearInterval(this.ladderTimer)
      this.ladderTimer = null
    }
    if (this.stallTimer) {
      clearInterval(this.stallTimer)
      this.stallTimer = null
    }
    if (this.running) await this.running.catch(() => {})
    await this.writer.close()
    if (this.deadLetters) await this.deadLetters.close()
    // The shutdown itself is the start of the next gap; the run that comes back
    // closes it from its own watermark, so nothing is opened here.
    if (this.degradedGap) {
      this.gaps.closeGap(this.degradedGap, this.eventNow, 'collector shut down')
      this.degradedGap = null
    }
    if (this.dbGap) {
      this.gaps.closeGap(this.dbGap, this.eventNow, 'collector shut down')
      this.dbGap = null
    }
    if (this.resumeGap) {
      this.gaps.closeGap(this.resumeGap, Date.now(), 'collector shut down')
      this.resumeGap = null
    }
    await this.gaps.shutdown()
    log(
      `${this.name} subscription stopped at cursor ${this.writer.committedSeq ?? 'none'}`,
    )
  }

  stats(): StreamStats {
    return {
      name: this.name,
      service: this.service,
      connected: this.connected,
      eventsSeen: this.eventsSeen,
      rowsWritten: this.writer.rowsWritten,
      flushErrors: this.writer.flushErrors,
      reconnects: this.reconnects,
      bufferDepth: this.writer.depth,
      lagMs: this.lagMs,
      lastEventAt: this.lastEventAt,
      lastFlushAt: this.writer.lastFlushAt,
      committedSeq: this.writer.committedSeq,
      mode: this.ladder?.name ?? 'normal',
      spilledRows: this.writer.spilledRows,
      spillBelowFloor: this.writer.spill?.belowFloor ?? false,
      spillRefused: this.writer.spill?.refusedBatches ?? 0,
      spillFreeBytes: this.writer.spill?.freeBytes ?? null,
      dbUnavailable: this.writer.dbUnavailable,
      deadLettered: this.deadLettered,
      deadLetterLost: this.deadLetterLost,
      stalls: this.stalls,
      loopRestarts: this.loopRestarts,
      openGaps: this.gaps.open.map((gap) => ({
        reason: gap.reason,
        startedAt: new Date(gap.startedAt).toISOString(),
        detail: gap.detail,
      })),
    }
  }

  private async readSubState(): Promise<{
    cursor: number
    lastEventAt: number | null
  } | null> {
    const res = await this.db
      .selectFrom('sub_state')
      .selectAll()
      .where('service', '=', this.service)
      .executeTakeFirst()
    if (!res) return null
    const lastEventAt = res.lastEventAt ? new Date(res.lastEventAt).getTime() : null
    return {
      cursor: Number(res.cursor),
      lastEventAt: lastEventAt !== null && Number.isFinite(lastEventAt) ? lastEventAt : null,
    }
  }

  async getCursor(): Promise<{ cursor?: number }> {
    const state = await this.readSubState()
    if (!state) return {}
    log(`${this.name} subscription resuming from cursor ${state.cursor}`)
    return { cursor: state.cursor }
  }
}

/**
 * An event timestamp further ahead than this is ignored when tracking the
 * newest event: relay clocks run a few seconds ahead of local time in normal
 * operation, but one badly wrong frame must not be able to peg lag at zero and
 * mask a stream that is genuinely behind.
 */
const MAX_CLOCK_AHEAD_MS = 5 * 60 * 1000

const noop = () => {}

/** the reason a connection was aborted by the stall watchdog */
class StreamStalled extends Error {
  constructor(silentMs: number) {
    super(`no frame for ${(silentMs / 1000).toFixed(1)}s`)
    this.name = 'StreamStalled'
  }
}

/**
 * `promise`, or a rejection with the signal's reason as soon as it aborts,
 * whichever comes first. A fresh promise each time, and the listener removed
 * once `promise` settles: racing against one long-lived "aborted" promise would
 * leave a reaction behind for every frame of the connection.
 */
const untilAborted = <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> => {
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

const seqOf = (evt: unknown): number | null => {
  if (evt && typeof evt === 'object' && 'seq' in evt) {
    const seq = (evt as { seq: unknown }).seq
    if (typeof seq === 'number' && Number.isFinite(seq)) return seq
  }
  return null
}

/**
 * Which record collections are worth decoding out of a commit.
 *
 * Part D sheds by *not decoding*, not by dropping rows after the fact: the CAR
 * lookup, the CBOR decode and the lexicon validation are where the CPU goes, and
 * Node has one thread to spend. Filtering here is what makes shedding likes an
 * actual throughput lever rather than a way to write fewer rows.
 */
export type WantedOps = {
  likes?: boolean
  reposts?: boolean
}

export const getOpsByType = async (
  evt: Commit,
  want: WantedOps = {},
): Promise<OperationsByType> => {
  const wantLikes = want.likes ?? true
  const wantReposts = want.reposts ?? true
  const opsByType: OperationsByType = {
    posts: { creates: [], updates: [], deletes: [] },
    reposts: { creates: [], updates: [], deletes: [] },
    likes: { creates: [], updates: [], deletes: [] },
    undecodable: [],
  }

  // The CAR is read when the first record is needed, not up front. A commit
  // that only deletes, or only touches collections the project does not store,
  // needs no record bytes, and a broken CAR must not cost it its deletions.
  // Keeping the promise means a CAR that fails is not parsed again for every
  // op: each one gets the same rejection.
  let car: ReturnType<typeof readCar> | null = null
  const blockFor = async (cid: NonNullable<Commit['ops'][number]['cid']>) => {
    car ??= readCar(evt.blocks)
    return (await car).blocks.get(cid)
  }

  for (const op of evt.ops) {
    const uri = `at://${evt.repo}/${op.path}`
    const [collection] = op.path.split('/')

    // Before anything is decoded (from the 3 Nov repair): a record the project
    // does not store cannot cost it anything. The September loop was one
    // undecodable `dev.knotless.ref` record.
    if (!isCollected(collection)) continue
    if (collection === ids.AppBskyFeedLike && !wantLikes) continue
    if (collection === ids.AppBskyFeedRepost && !wantReposts) continue

    if (op.action === 'create' || op.action === 'update') {
      // Likes and reposts carry nothing editable -- only a subject and a
      // timestamp -- and an update op on one is vanishingly rare. Recording it
      // would add a second engagement row for the same uri and inflate every
      // count derived from the table, so it is skipped, and not even decoded.
      if (op.action === 'update' && collection !== ids.AppBskyFeedPost) continue
      if (!op.cid) {
        recordDrop(`${collection}: op without cid`)
        continue
      }
      let record: ReturnType<typeof cborToLexRecord>
      try {
        const recordBytes = await blockFor(op.cid)
        if (!recordBytes) {
          recordDrop(`${collection}: record block missing from the commit`)
          continue
        }
        record = cborToLexRecord(recordBytes)
      } catch (err) {
        // R1.1: one record that cannot be decoded costs only itself. Its
        // siblings in the commit are still stored, and the caller keeps the
        // whole event in the dead-letter file for a fixed parser.
        const error = err instanceof Error ? err.message : String(err)
        opsByType.undecodable.push({ path: op.path, error })
        recordDrop(dropReason(`${collection}: undecodable record`, err))
        continue
      }
      const write = { uri, cid: op.cid.toString(), author: evt.repo }
      if (collection === ids.AppBskyFeedPost && isPost(record)) {
        // An edit replaces the post's content: the previous text, embeds and
        // link card stop being publicly visible exactly as a deletion would
        // remove them, so it belongs to what the project measures. `post` is
        // keyed (uri, indexedAt), which makes it a version table -- the edit is
        // an additional row rather than an overwrite of the original.
        const bucket =
          op.action === 'update'
            ? opsByType.posts.updates
            : opsByType.posts.creates
        bucket.push({ record, ...write })
      } else if (collection === ids.AppBskyFeedRepost && isRepost(record)) {
        opsByType.reposts.creates.push({ record, ...write })
      } else if (collection === ids.AppBskyFeedLike && isLike(record)) {
        opsByType.likes.creates.push({ record, ...write })
      }
    }

    if (op.action === 'delete') {
      if (collection === ids.AppBskyFeedPost) {
        opsByType.posts.deletes.push({ uri })
      } else if (collection === ids.AppBskyFeedRepost) {
        opsByType.reposts.deletes.push({ uri })
      } else if (collection === ids.AppBskyFeedLike) {
        opsByType.likes.deletes.push({ uri })
      }
    }
  }

  return opsByType
}

/** the three collections the project stores; everything else is out of scope, not dropped */
const isCollected = (collection: string): boolean =>
  collection === ids.AppBskyFeedPost ||
  collection === ids.AppBskyFeedRepost ||
  collection === ids.AppBskyFeedLike

type OperationsByType = {
  posts: Operations<PostRecord>
  reposts: Operations<RepostRecord>
  likes: Operations<LikeRecord>
  /** wanted records that could not be read out of the commit */
  undecodable: { path: string; error: string }[]
}

type Operations<T = Record<string, unknown>> = {
  creates: WriteOp<T>[]
  /** only ever populated for posts -- see getOpsByType */
  updates: WriteOp<T>[]
  deletes: DeleteOp[]
}

type WriteOp<T> = {
  uri: string
  cid: string
  author: string
  record: T
}

type DeleteOp = {
  uri: string
}

export const isPost = (obj: unknown): obj is PostRecord => {
  return isType(obj, ids.AppBskyFeedPost)
}

export const isRepost = (obj: unknown): obj is RepostRecord => {
  return isType(obj, ids.AppBskyFeedRepost)
}

export const isLike = (obj: unknown): obj is LikeRecord => {
  return isType(obj, ids.AppBskyFeedLike)
}

const isType = (obj: unknown, nsid: string) => {
  // `converted` stays undefined if toBlobRefs itself threw -- an unparseable
  // legacy blob cid does that -- in which case there is nothing to retry with.
  let converted: unknown
  try {
    converted = toBlobRefs(obj)
    lexicons.assertValidRecord(nsid, converted)
    return true
  } catch (err) {
    // A record whose only defect is `createdAt` is still a record the project
    // wants: `recordTimestamp` re-parses that field leniently and `post`.
    // `createdAt` is nullable precisely so an unusable one is stored as unknown
    // rather than costing the whole post (db/schema.ts). The reference
    // implementation normalises these instead of rejecting them, so the posts
    // are live on the network and excluding them would understate the corpus.
    if (converted !== undefined && createdAtWasTheOnlyDefect(nsid, converted)) {
      if (recordRecovery(`${nsid}: Record/createdAt is not a valid datetime`)) {
        log(`admitting ${nsid} records whose createdAt is unusable`)
      }
      return true
    }
    // A6: the collection has already been matched by the caller, so this is a
    // record the project wanted and could not use -- an exclusion from the
    // corpus, not a record of some other type passing by.
    if (recordDrop(dropReason(nsid, err))) {
      logError(`dropping invalid ${nsid} record`, err)
    }
    return false
  }
}

/**
 * A datetime the validator accepts, used only to ask whether `createdAt` was
 * the sole reason a record failed. It is never stored: validation runs on a
 * copy, and the storage path reads the record's own untouched field, so a
 * timestamp that cannot be parsed still lands in the database as null.
 */
const PLACEHOLDER_CREATED_AT = '1970-01-01T00:00:00.000Z'

const createdAtWasTheOnlyDefect = (nsid: string, converted: unknown): boolean => {
  if (!converted || typeof converted !== 'object' || Array.isArray(converted)) {
    return false
  }
  try {
    lexicons.assertValidRecord(nsid, {
      ...converted,
      createdAt: PLACEHOLDER_CREATED_AT,
    })
    return true
  } catch {
    return false
  }
}

/**
 * Re-validate a frame with `since` nulled, returning the frame if that was the
 * only thing wrong with it and undefined otherwise. Nulling is safe rather than
 * lossy: the lexicon declares `since` nullable, and no part of the collector
 * reads it -- the cursor is driven by `seq`.
 */
const retryWithoutSince = <Evt>(
  method: string,
  value: unknown,
): Evt | undefined => {
  if (
    !value ||
    typeof value !== 'object' ||
    (value as { since?: unknown }).since == null
  ) {
    return undefined
  }
  try {
    return lexicons.assertValidXrpcMessage<Evt>(method, {
      ...value,
      since: null,
    })
  } catch {
    return undefined
  }
}

/**
 * `cborToLexRecord` decodes blobs into plain lex-data objects
 * (`{ $type: 'blob', ref, mimeType, size }`), but the lexicon validator still
 * requires `BlobRef` instances, so every record carrying an image or video has
 * to be converted before it will validate. Skipping this silently rejects about
 * a third of all posts -- every one with media or a link-card thumbnail.
 */
const toBlobRefs = (obj: unknown): unknown => {
  if (Array.isArray(obj)) {
    return obj.map(toBlobRefs)
  }
  if (obj && typeof obj === 'object') {
    if (obj instanceof BlobRef) return obj
    const blob = BlobRef.asBlobRef(obj)
    if (blob) return blob
    return Object.entries(obj).reduce((acc, [key, val]) => {
      return Object.assign(acc, { [key]: toBlobRefs(val) })
    }, {} as Record<string, unknown>)
  }
  return obj
}
