import {
  connectionStringFromEnv,
  createDb,
  describeConnection,
  migrateToLatest,
} from './db/index.js'
import { FirehoseSubscription } from './subscription.js'
import { LabelSubscription } from './labelSubscription.js'
import { startHealthServer, startStatsLogger } from './util/health.js'
import { initPartitions, startPartitionMaintainer } from './util/partitions.js'
import { ensureAnalysisRole } from './util/analysisRole.js'
import { pendingSpillFiles } from './util/spill.js'
import { retryUntilDone, startupState } from './util/startup.js'
import { describeError, envInt, log, logError } from './util/common.js'

// R1.3: the collector exits only on SIGTERM or SIGINT. A promise rejection that
// nothing handled is a bug, but by default Node ends the process over it, and
// a restart cannot fix a bug: it would only add a restart loop to it.
let unhandled = 0
process.on('unhandledRejection', (reason) => {
  unhandled++
  if (unhandled <= 10 || unhandled % 1000 === 0) {
    logError(
      `unhandled promise rejection #${unhandled}; the collector keeps running`,
      reason,
    )
  }
})

const startup = startupState()

const run = async () => {
  const connectionString = connectionStringFromEnv()

  // the URL carries a password, so report only where it came from
  log(`Connecting to database: ${describeConnection()}`)

  // Nothing here touches the database yet: the pool connects on first use.
  const db = createDb(connectionString)
  const reconnectDelay = parseInt(process.env.COLLECTOR_SUBSCRIPTION_RECONNECT_DELAY || '3000', 10)
  // Part D's bottom rung writes here. Already mounted as a volume in compose.
  const dataDir = process.env.COLLECTOR_DATA_DIR || '/app/data'

  const firehose = new FirehoseSubscription(
    db,
    process.env.COLLECTOR_SUBSCRIPTION_ENDPOINT || 'wss://bsky.network',
    {
      dataDir,
      ladder: {
        shedLikesLagMs: envInt('COLLECTOR_SHED_LIKES_LAG_MS', 60_000),
        shedRepostsLagMs: envInt('COLLECTOR_SHED_REPOSTS_LAG_MS', 300_000),
        spillLagMs: envInt('COLLECTOR_SPILL_LAG_MS', 900_000),
        recoverAfterMs: envInt('COLLECTOR_LADDER_RECOVER_MS', 120_000),
      },
    },
  )

  const labelSub = new LabelSubscription(
    db,
    process.env.COLLECTOR_LABEL_SUBSCRIPTION_ENDPOINT || 'wss://mod.bsky.app',
    { dataDir },
  )

  const streams = [firehose, labelSub]
  const stats = () => streams.map((stream) => stream.stats())

  // R1.3: first, so that whatever happens to the database the endpoint is up
  // and says what the collector is waiting for.
  const health = startHealthServer({
    port: envInt('COLLECTOR_PORT', 3000),
    host: process.env.COLLECTOR_LISTENHOST || '0.0.0.0',
    maxLagMs: envInt('COLLECTOR_MAX_LAG_MS', 600_000),
    streams: stats,
    startup: () => startup,
  })

  let statsLogger: NodeJS.Timeout | null = null
  let partitionMaintainer: NodeJS.Timeout | null = null
  // aborts the startup retries, so a stop while waiting for the database is
  // immediate
  const stopping = new AbortController()

  // Before anything waits on the database, so `docker stop` works at any point.
  // Without this, `docker stop` discards whatever is buffered along with the
  // cursor position covering it.
  let shuttingDown = false
  const shutdown = async (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    log(`${signal} received, shutting down`)
    stopping.abort()

    // never let a wedged flush outlast docker's kill timer
    const hardExit = setTimeout(() => {
      logError('shutdown timed out, exiting')
      process.exit(1)
    }, envInt('COLLECTOR_SHUTDOWN_TIMEOUT_MS', 8_000))
    hardExit.unref()

    if (statsLogger) clearInterval(statsLogger)
    if (partitionMaintainer) clearInterval(partitionMaintainer)
    health.close()
    try {
      // a stream that never started has nothing to flush, and stops at once
      await Promise.all(streams.map((stream) => stream.stop()))
      await db.destroy()
      log('shutdown complete')
      process.exit(0)
    } catch (err) {
      logError('error during shutdown', err)
      process.exit(1)
    }
  }

  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))

  // R1.3: every step that needs the database is retried here until it works,
  // rather than ending the process and leaving the retry to docker.
  const retry = { state: startup, signal: stopping.signal }
  await retryUntilDone('database migrations', () => migrateToLatest(connectionString), retry)
  if (stopping.signal.aborted) return

  // R0.4: the read-only `analysis` login (scripts/README.md), brought in line
  // with .env at every start. Logged rather than fatal, like the partitions
  // below: a login for analysis is not worth stopping the collection for.
  const analysisPassword = process.env.COLLECTOR_ANALYSIS_PASSWORD || ''
  if (analysisPassword) {
    try {
      await ensureAnalysisRole(db, analysisPassword)
      log('analysis login set up')
    } catch (err) {
      logError('could not set up the analysis login', err)
    }
  } else {
    log('COLLECTOR_ANALYSIS_PASSWORD is not set: the analysis login is left as it is')
  }

  // Monthly partitions have to exist before anything is written to them.
  // Logged rather than fatal: the default partition catches rows in the
  // meantime, and refusing to collect at all would be the worse failure.
  const partitionMonthsAhead = envInt('COLLECTOR_PARTITION_MONTHS_AHEAD', 2)
  try {
    await initPartitions(db, partitionMonthsAhead)
  } catch (err) {
    logError('could not ensure monthly partitions at startup', err)
  }
  partitionMaintainer = startPartitionMaintainer(
    db,
    envInt('COLLECTOR_PARTITION_INTERVAL_MS', 3_600_000),
    partitionMonthsAhead,
  )

  const unreconciled = await pendingSpillFiles(dataDir)
  if (unreconciled.length > 0) {
    logError(
      `${unreconciled.length} spill file(s) in ${dataDir} hold rows that are ` +
        `not in the database; run \`node dist/backfill.js\` to reconcile them:\n  ` +
        unreconciled.join('\n  '),
    )
  }

  // The disk fallback and the gap covering however long this stream was down.
  // Before run(), so the gap starts at the watermark the last run committed
  // rather than at whenever the first frame happens to arrive.
  for (const stream of streams) {
    await retryUntilDone(`${stream.name} stream startup`, () => stream.init(), retry)
    if (stopping.signal.aborted) return
  }

  statsLogger = startStatsLogger(
    stats,
    envInt('COLLECTOR_STATS_INTERVAL_MS', 60_000),
  )

  // run() restarts its own loop if it ever ends other than by stop(), so this
  // only reports what should be impossible
  for (const stream of streams) {
    stream.run(reconnectDelay).catch((err) => {
      logError(`${stream.name} subscription exited unexpectedly`, err)
    })
  }

  startup.status = 'running'
  log('🔥 Firehose collection started')
}

// Only a bug gets here: every failure startup expects is retried inside run().
// Exiting would let docker restart the collector into the same bug, about once a
// minute, with nothing on /health; staying up keeps the reason on /health
// until someone looks, and the monitor alerts on the watermark either way.
run().catch((err) => {
  startup.status = 'startup failed'
  startup.lastError = describeError(err)
  logError('collector failed to start; it stays up only to report this on /health', err)
})
