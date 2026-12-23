import { backoffDelay, describeError, envInt, log, logError, wait } from './common.js'

/**
 * R1.3 -- where startup has got to, for the health endpoint.
 *
 * On 11 Dec the disk filled, Postgres went into a PANIC loop, and the collector
 * exited at startup because it could not run its migrations. Docker restarted
 * it about once a minute for 3.5 days, 5,084 times. Nothing was collected, and
 * /health was never up long enough to say why (L1d). Now the health endpoint
 * comes up first and stays up, and every step that needs the database is
 * retried inside the process until it works.
 */
export type StartupState = {
  status: 'starting' | 'waiting for database' | 'running' | 'startup failed'
  /** the step that is failing, while status is 'waiting for database' */
  step: string | null
  /** failed attempts at that step so far */
  attempts: number
  /** when the current wait began */
  waitingSince: number | null
  /** the latest error, as one line: an error code and message, no stack */
  lastError: string | null
}

export const startupState = (): StartupState => ({
  status: 'starting',
  step: null,
  attempts: 0,
  waitingSince: null,
  lastError: null,
})

/**
 * Run `fn` until it succeeds, backing off between attempts, and report the wait
 * in `state`. Resolves `undefined` only if `signal` aborts first (shutdown);
 * never rejects. Meant for steps that fail because the database is down, which
 * is every step at startup that can fail at all.
 *
 * Logged on the first failure, whenever the error changes, and otherwise at
 * most every ten minutes, so an outage of days stays a handful of lines.
 */
export const retryUntilDone = async <T>(
  step: string,
  fn: () => Promise<T>,
  opts: {
    state: StartupState
    signal: AbortSignal
    baseMs?: number
    ceilingMs?: number
  },
): Promise<T | undefined> => {
  const { state, signal } = opts
  const baseMs = opts.baseMs ?? 1_000
  const ceilingMs =
    opts.ceilingMs ?? envInt('COLLECTOR_DB_RETRY_MAX_DELAY_MS', 30_000)
  const logEveryMs = 10 * 60 * 1000
  let attempt = 0
  let startedAt: number | null = null
  let lastLoggedAt = 0
  let lastLogged: string | null = null

  while (!signal.aborted) {
    try {
      const result = await fn()
      if (startedAt !== null) {
        log(
          `${step}: succeeded after ${attempt} failed attempt(s) and ` +
            `${((Date.now() - startedAt) / 1000).toFixed(0)}s of waiting for the database`,
        )
      }
      state.status = 'starting'
      state.step = null
      state.attempts = 0
      state.waitingSince = null
      state.lastError = null
      return result
    } catch (err) {
      if (signal.aborted) break
      attempt++
      const now = Date.now()
      startedAt ??= now
      const message = describeError(err)
      state.status = 'waiting for database'
      state.step = step
      state.attempts = attempt
      state.waitingSince = startedAt
      state.lastError = message

      const delay = backoffDelay(attempt, baseMs, ceilingMs)
      if (message !== lastLogged || now - lastLoggedAt >= logEveryMs) {
        lastLogged = message
        lastLoggedAt = now
        logError(
          `${step} failed (attempt ${attempt}, waiting for the database for ` +
            `${((now - startedAt) / 1000).toFixed(0)}s); retrying in the ` +
            `process, next in ${(delay / 1000).toFixed(1)}s: ${message}`,
        )
      }
      await wait(delay, signal)
    }
  }
  return undefined
}
