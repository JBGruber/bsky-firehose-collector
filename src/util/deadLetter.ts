import { mkdir, open, FileHandle } from 'fs/promises'
import { join } from 'path'
import { lexToJson } from '@atproto/lexicon'
import { log, logError } from './common.js'

/**
 * R1.1 -- where an event goes when it cannot be turned into rows.
 *
 * Until now an exception while preparing one event ended the connection, and
 * the stream resubscribed from the committed cursor, which is before that
 * event. So the same frame came back and failed again: 1,149 times in
 * September over one undecodable record, and again in November, each time
 * until someone patched the code by hand. Restarting does not help either,
 * because the restart replays the same event. The only way past is to move
 * the cursor past the event. This file makes that lossless: the event is kept
 * whole, and a fixed parser can decode it later.
 *
 * Every line is one event:
 *
 *   { "v":1, "stream":"repo", "service":"wss://bsky.network", "seq":123,
 *     "at":"2027-…", "partial":false, "truncated":false,
 *     "error":"…", "stack":"…", "event":{…} }
 *
 * `event` is the frame exactly as `prepare()` received it, in the atproto JSON
 * form: CIDs as `{"$link":…}` and bytes as `{"$bytes":<base64>}`. For a commit
 * that includes `seq`, `repo`, `time`, the ops and the raw CAR blocks, and
 * `jsonToLex` from `@atproto/lexicon` turns the line back into the same frame.
 * `at` is the wall clock when the event was set aside, which is what
 * `eventIndexedAt` clamped against, so a replay can reproduce the same
 * partition key.
 *
 * `partial` means the rest of the event was stored, and `failedOps` names the
 * records that were not. `truncated` means the daily budget was used up and the
 * line carries no bytes (see `write`).
 *
 * The files are named `deadletter-*.ndjson`, not `spill-*.ndjson`, so
 * `dist/backfill.js` never mistakes them for rows.
 */
export type DeadLetter = {
  stream: string
  seq: number | null
  error: unknown
  /** set when the rest of the event was stored: the records that were not */
  failedOps?: { path: string; error: string }[]
  event: unknown
}

export class DeadLetterWriter {
  private handle: FileHandle | null = null
  private openDay: string | null = null
  /** bytes in today's file, including what earlier runs wrote to it */
  private bytesToday = 0
  /** writes are chained rather than concurrent: NDJSON tolerates no interleaving */
  private queue: Promise<void> = Promise.resolve()
  private warned = false
  private budgetWarnedDay: string | null = null

  /** events written in full */
  public written = 0
  /** events written without their bytes because the daily budget was used up */
  public truncated = 0

  private constructor(
    private dir: string,
    private service: string,
    private maxBytesPerDay: number,
  ) {}

  /** null if the directory cannot be used: events are then skipped and counted as lost */
  static async create(
    dir: string,
    service: string,
    maxBytesPerDay: number,
  ): Promise<DeadLetterWriter | null> {
    const writer = new DeadLetterWriter(dir, service, maxBytesPerDay)
    try {
      await mkdir(dir, { recursive: true })
    } catch (err) {
      logError(
        `dead-letter directory ${dir} is not usable; events that cannot be ` +
          `processed will be skipped without a copy for ${service}`,
        err,
      )
      return null
    }
    return writer
  }

  path(day: string): string {
    const slug = this.service.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '')
    return join(this.dir, `deadletter-${slug}-${day}.ndjson`)
  }

  /**
   * Append one event and fsync it. Resolves only once the bytes are on disk:
   * the caller moves the cursor past the event on the strength of this copy.
   * `kept` means the event was written whole, `truncated` that it was written
   * without its bytes, `failed` that nothing was written.
   *
   * A bug that fails every event would send the whole firehose here, at tens
   * of gigabytes a day. The disk-full incident of 11 Dec showed what a
   * fallback that can fill the disk does, so past `maxBytesPerDay` a line keeps
   * everything except the bytes. That is still enough to know which records
   * are missing (repo, path and CID of each op), at a few hundred bytes an
   * event.
   */
  async write(entry: DeadLetter): Promise<'kept' | 'truncated' | 'failed'> {
    let result: 'kept' | 'truncated' | 'failed' = 'failed'
    this.queue = this.queue.then(async () => {
      try {
        const handle = await this.file()
        let line = serialize(this.service, entry, false)
        let truncated = false
        if (this.bytesToday + Buffer.byteLength(line) > this.maxBytesPerDay) {
          line = serialize(this.service, entry, true)
          truncated = true
        }
        await handle.write(line)
        await handle.sync()
        this.bytesToday += Buffer.byteLength(line)
        if (truncated) {
          this.truncated++
          if (this.budgetWarnedDay !== this.openDay) {
            this.budgetWarnedDay = this.openDay
            logError(
              `${this.service}: dead-letter budget of ${this.maxBytesPerDay} bytes ` +
                `for today is used up; further events are recorded without their ` +
                `blocks (COLLECTOR_DEADLETTER_MAX_BYTES_PER_DAY)`,
            )
          }
        } else {
          this.written++
        }
        this.warned = false
        result = truncated ? 'truncated' : 'kept'
      } catch (err) {
        if (!this.warned) {
          logError(`${this.service}: could not append to the dead-letter file`, err)
          this.warned = true
        }
        await this.reopen()
      }
    })
    await this.queue
    return result
  }

  async close(): Promise<void> {
    await this.queue
    await this.reopen()
  }

  private async file(): Promise<FileHandle> {
    const day = today()
    if (this.handle && this.openDay === day) return this.handle
    await this.reopen()
    const path = this.path(day)
    this.handle = await open(path, 'a')
    this.openDay = day
    // a restart loop must not reset the budget
    this.bytesToday = (await this.handle.stat()).size
    if (this.bytesToday === 0) log(`${this.service}: dead-letter file opened at ${path}`)
    return this.handle
  }

  private async reopen(): Promise<void> {
    const handle = this.handle
    this.handle = null
    this.openDay = null
    if (handle) await handle.close().catch(() => {})
  }
}

const today = (): string =>
  new Date().toISOString().slice(0, 10).replace(/-/g, '')

const MAX_ERROR_CHARS = 2_000

const serialize = (service: string, entry: DeadLetter, truncate: boolean): string => {
  const err = entry.error
  const head = {
    v: 1,
    stream: entry.stream,
    service,
    seq: entry.seq,
    at: new Date().toISOString(),
    partial: entry.failedOps !== undefined,
    truncated: truncate,
    error: (err instanceof Error ? err.message : String(err)).slice(0, MAX_ERROR_CHARS),
    stack: err instanceof Error && err.stack ? err.stack.slice(0, MAX_ERROR_CHARS) : null,
    failedOps: entry.failedOps ?? null,
  }
  try {
    const event = lexToJson(truncate ? withoutBytes(entry.event) : entry.event)
    return JSON.stringify({ ...head, event }, bigintSafe) + '\n'
  } catch (serr) {
    // The event is malformed by definition, so it may not even serialize. The
    // seq and the error are still worth a line.
    const reason = serr instanceof Error ? serr.message : String(serr)
    return JSON.stringify({ ...head, event: null, serializeError: reason }) + '\n'
  }
}

const bigintSafe = (_key: string, value: unknown) =>
  typeof value === 'bigint' ? value.toString() : value

/**
 * The event with every byte array replaced by null. Only plain objects and
 * arrays are walked: CIDs and blob refs are class instances, and `lexToJson`
 * knows how to write those.
 */
const withoutBytes = (value: unknown): unknown => {
  if (value instanceof Uint8Array) return null
  if (Array.isArray(value)) return value.map(withoutBytes)
  if (value && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(value)) out[key] = withoutBytes(val)
    return out
  }
  return value
}
