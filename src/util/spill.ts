import { mkdir, open, readdir, statfs, FileHandle } from 'fs/promises'
import { join } from 'path'
import { envInt, log, logError } from './common.js'

const GiB = 1024 ** 3

/**
 * R2.2a -- the free space below which nothing more is spilled:
 * `COLLECTOR_SPILL_FLOOR_GB`, in GiB as `df -h` counts them, default 100.
 */
export const spillFloorBytes = (): number =>
  Math.max(0, envInt('COLLECTOR_SPILL_FLOOR_GB', 100)) * GiB

/**
 * Space on the filesystem holding `dir` that a process without root can still
 * use. `bavail` rather than `bfree`: ext4 keeps 5% of its blocks for root, and
 * Postgres runs as uid 999, so the reserve is space Postgres cannot have. On
 * 11 Dec 2026 the collector, running as root, kept writing into it after
 * Postgres no longer could (L1b).
 */
export const freeBytes = async (dir: string): Promise<number> => {
  const fs = await statfs(dir)
  return fs.bavail * fs.bsize
}

export type SpillOptions = {
  /**
   * Refuse to write once less than this is free on the spill directory's
   * filesystem. 0, the default, means no floor; the streams pass
   * `spillFloorBytes()`.
   */
  floorBytes?: number
  /** how free space is measured; replaceable for the checks */
  freeBytes?: (dir: string) => Promise<number>
}

/**
 * The bottom rung of the fallback ladder (Part D): rows that cannot go to
 * Postgres -- or that would cost too much to put there while the stream is
 * already far behind -- are appended to an NDJSON file under the `data` volume
 * and reconciled offline with `dist/backfill.js`.
 *
 * What is written is the batch the writer had already assembled, not the raw
 * frame it came from. The plan said raw frames; derived rows are better on every
 * axis that matters here. They are roughly a fifth of the size, because a repo
 * commit carries a whole CAR of MST blocks around the one record that is being
 * kept. Backfill is then the same multi-row insert the collector would have run,
 * against the same `on conflict do nothing` keys, instead of a second
 * implementation of `getOpsByType` that could drift from the first. And the
 * decoding has already happened by the time a write fails, so spilling the frame
 * would not save the CPU that the shed rungs above this one are there to save.
 *
 * Every line is one flushed batch:
 *
 *   { "v":1, "service":"wss://bsky.network", "seq":123, "at":"2026-…",
 *     "tables": { "post":[…], "engagement":[…] } }
 *
 * `seq` is the cursor the batch covers. It is not advanced in `sub_state` while
 * spilling, so the relay replays the same range if it is still within retention
 * -- the spill file is the copy that survives when it is not.
 *
 * R2.2a -- the fallback must never be what fills the disk. The spill file sits
 * on the same filesystem as Postgres, and on 11 Dec 2026 it helped take the
 * last space Postgres needed for WAL and checkpoints, which turned "cannot
 * extend a table" into a PANIC loop (L1b). So free space is measured before
 * every write, and below `floorBytes` the write is refused. A refused batch is
 * not lost: the cursor does not move past it, and the relay replays it.
 */
export class SpillWriter {
  private handle: FileHandle | null = null
  private openDay: string | null = null
  /** writes are chained rather than concurrent: NDJSON tolerates no interleaving */
  private queue: Promise<void> = Promise.resolve()
  private warned = false
  private statfsWarned = false
  private readonly floorBytes: number
  private readonly measure: (dir: string) => Promise<number>

  public linesWritten = 0
  public rowsWritten = 0
  /** free space found by the most recent write; null before the first */
  public freeBytes: number | null = null
  /** the most recent write was refused because of the floor */
  public belowFloor = false
  /** batches refused because of the floor, since startup */
  public refusedBatches = 0

  private constructor(
    private dir: string,
    private service: string,
    opts: SpillOptions,
  ) {
    this.floorBytes = opts.floorBytes ?? 0
    this.measure = opts.freeBytes ?? freeBytes
  }

  /**
   * A spill directory that cannot be created disables spilling rather than
   * stopping the collector: losing the bottom rung of the ladder is bad, and
   * not collecting at all is worse.
   */
  static async create(
    dir: string,
    service: string,
    opts: SpillOptions = {},
  ): Promise<SpillWriter | null> {
    const writer = new SpillWriter(dir, service, opts)
    try {
      await mkdir(dir, { recursive: true })
    } catch (err) {
      logError(
        `spill directory ${dir} is not usable; the disk fallback is disabled ` +
          `for ${service} (set COLLECTOR_DATA_DIR to a writable path)`,
        err,
      )
      return null
    }
    log(
      `${service}: disk fallback ready at ${writer.path(today())}` +
        (writer.floorBytes > 0
          ? `; it stops below ${gib(writer.floorBytes)} free`
          : '; no free-space floor'),
    )
    return writer
  }

  /** current file, so the health endpoint can say where the data went */
  path(day: string): string {
    const slug = this.service.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '')
    return join(this.dir, `spill-${slug}-${day}.ndjson`)
  }

  /**
   * Append one batch. Resolves true only once the bytes are on the platter:
   * the caller is entitled to treat a spilled batch as durable and move past
   * it, so an unsynced write would be a worse lie than not spilling at all.
   * Resolves false if the write failed, or was refused because free space is
   * below the floor (then `belowFloor` is true).
   */
  async write(payload: {
    seq: number | null
    tables: Record<string, unknown[]>
  }): Promise<boolean> {
    const rows = Object.values(payload.tables).reduce(
      (sum, table) => sum + table.length,
      0,
    )
    if (rows === 0) return true

    const line =
      JSON.stringify({
        v: 1,
        service: this.service,
        seq: payload.seq,
        at: new Date().toISOString(),
        tables: payload.tables,
      }) + '\n'

    let ok = false
    this.queue = this.queue.then(async () => {
      // inside the queue, so a write waiting behind another sees the space
      // that one left
      if (!(await this.aboveFloor(rows))) return
      try {
        const handle = await this.file()
        await handle.write(line)
        await handle.sync()
        this.linesWritten++
        this.rowsWritten += rows
        this.warned = false
        ok = true
      } catch (err) {
        if (!this.warned) {
          logError(`${this.service}: could not append to the spill file`, err)
          this.warned = true
        }
        await this.reopen()
      }
    })
    await this.queue
    return ok
  }

  async close(): Promise<void> {
    await this.queue
    await this.reopen()
  }

  /**
   * Whether there is room to write. Logged once when free space falls below
   * the floor and once when it is back above it, not once per batch.
   *
   * If free space cannot be measured, the write goes ahead: a directory that
   * cannot be read this way will most likely refuse the write too, which is
   * handled, and a broken measurement must not take away the fallback.
   */
  private async aboveFloor(rows: number): Promise<boolean> {
    if (this.floorBytes <= 0) return true
    let free: number
    try {
      free = await this.measure(this.dir)
      this.statfsWarned = false
    } catch (err) {
      if (!this.statfsWarned) {
        this.statfsWarned = true
        logError(
          `${this.service}: could not measure free space in ${this.dir}; ` +
            `spilling without the floor until it can be`,
          err,
        )
      }
      return true
    }
    this.freeBytes = free
    if (free >= this.floorBytes) {
      if (this.belowFloor) {
        this.belowFloor = false
        log(
          `${this.service}: ${gib(free)} free in ${this.dir} again, above the ` +
            `spill floor of ${gib(this.floorBytes)}; spilling resumes ` +
            `(${this.refusedBatches} batch(es) were refused meanwhile)`,
        )
      }
      return true
    }
    this.refusedBatches++
    if (!this.belowFloor) {
      this.belowFloor = true
      logError(
        `${this.service}: only ${gib(free)} free in ${this.dir}, below the spill ` +
          `floor of ${gib(this.floorBytes)}; batches are no longer written to ` +
          `the spill file, so that Postgres keeps that space. While the ` +
          `database cannot be written to either, the stream waits and replays ` +
          `from its committed cursor, which works only while the relay still ` +
          `holds that range (72 h). Free space on the disk, or add more ` +
          `(refused a batch of ${rows} rows)`,
      )
    }
    return false
  }

  private async file(): Promise<FileHandle> {
    const day = today()
    if (this.handle && this.openDay === day) return this.handle
    // rotate: a file per UTC day keeps any one of them small enough to move,
    // and makes it obvious which days a backfill still has to cover
    await this.reopen()
    this.handle = await open(this.path(day), 'a')
    this.openDay = day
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

const gib = (bytes: number): string => `${(bytes / GiB).toFixed(1)} GiB`

/**
 * Spill files still sitting in the data directory. Anything listed here is data
 * the collector holds but Postgres does not, so it is reported at startup and
 * kept in the health output until `dist/backfill.js` has been run and the files
 * renamed away.
 */
export const pendingSpillFiles = async (dir: string): Promise<string[]> => {
  try {
    const names = await readdir(dir)
    return names
      .filter((name) => name.startsWith('spill-') && name.endsWith('.ndjson'))
      .sort()
      .map((name) => join(dir, name))
  } catch {
    return []
  }
}
