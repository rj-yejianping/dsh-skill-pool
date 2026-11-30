/**
 * Host-side schedule for automatic source updates.
 *
 * The pool already has a manual "check" and "update-all" path in the panel. This
 * module decides *when* the Host runs them on its own, so an import from a
 * moving repository stays current without the panel being open:
 *
 * - `autoUpdateMode: 'check'` only records each source's remote commit;
 * - `autoUpdateMode: 'update'` also downloads and reinstalls the sources that
 *   moved (the same batched, one-clone-per-repository path the panel uses);
 * - `autoUpdateSchedule: 'daily'` runs at one local clock time (`autoUpdateTime`),
 * - `autoUpdateSchedule: 'interval'` runs every `autoUpdateIntervalHours`.
 *
 * The module owns no state and imports nothing: `nextRunAt` is pure so a test
 * can pin a clock, and `createAutoUpdater` takes its timer and clock from the
 * caller. The Host plugin wires the two to the store and the web API.
 *
 * A missed slot is not replayed as a burst: both schedules always resolve to the
 * first slot strictly after `now`, and a host that was down simply waits for the
 * next slot.
 *
 * @module dsh-skill-pool/auto-update
 */

const ONE_HOUR_MS = 3_600_000

/** Fallback interval when a document carries an unusable value. */
const FALLBACK_INTERVAL_HOURS = 6

/** Default daily clock time when a document carries an unusable value. */
const FALLBACK_TIME = { hours: 3, minutes: 0 }

/** How long to wait before retrying a schedule read that failed. */
const SCHEDULE_RETRY_MS = 5 * 60_000

/**
 * Parse one 24-hour clock time.
 * @param {unknown} text - candidate `HH:MM` text.
 * @returns {{hours: number, minutes: number}|null} parsed time, or null.
 */
export function parseTimeOfDay(text) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(typeof text === 'string' ? text : '')
  if (match === null) return null
  return { hours: Number(match[1]), minutes: Number(match[2]) }
}

/** Coerce a Date/ISO string/number into a valid Date, else null. */
function asDate(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  if (typeof value === 'string' || typeof value === 'number') {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? null : date
  }
  return null
}

/** Whether two dates fall on the same local calendar day. */
function sameLocalDay(left, right) {
  return (
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate()
  )
}

/**
 * Resolve the next time an automatic run is due.
 *
 * Returns null when the schedule is off or unusable, so the caller simply keeps
 * no timer. Both branches look strictly forward: a slot that already passed is
 * skipped instead of replayed, which keeps a host that was down for days from
 * starting a burst of back-to-back downloads.
 *
 * @param {object} settings - normalized settings section.
 * @param {string|Date|null} [lastRunAt] - `autoUpdateLastRun.at` of the previous run.
 * @param {Date} [now] - clock to plan against (tests pin it).
 * @returns {Date|null} next run time, or null when nothing is scheduled.
 */
export function nextRunAt(settings, lastRunAt, now = new Date()) {
  const mode = settings?.autoUpdateMode
  if (mode !== 'check' && mode !== 'update') return null
  const current = asDate(now)
  if (current === null) return null
  const last = asDate(lastRunAt ?? null)

  if (settings.autoUpdateSchedule === 'interval') {
    const hours = Number(settings.autoUpdateIntervalHours)
    const intervalHours =
      Number.isFinite(hours) && hours >= 1 && hours <= 168 ? hours : FALLBACK_INTERVAL_HOURS
    const interval = intervalHours * ONE_HOUR_MS
    // The previous run anchors the cadence, so restarting the Host does not push
    // the first run further out than one interval.
    const anchor = last !== null && last.getTime() <= current.getTime() ? last.getTime() : current.getTime()
    let next = anchor + interval
    if (next <= current.getTime()) {
      const missed = Math.floor((current.getTime() - next) / interval) + 1
      next += missed * interval
    }
    return new Date(next)
  }

  const time = parseTimeOfDay(settings.autoUpdateTime) ?? FALLBACK_TIME
  const candidate = new Date(
    current.getFullYear(),
    current.getMonth(),
    current.getDate(),
    time.hours,
    time.minutes,
    0,
    0,
  )
  // A run that already happened at or after this slot (a manual run, or a
  // scheduled one that won the race) covers it; the next slot is tomorrow.
  if (last !== null && sameLocalDay(last, candidate) && last.getTime() >= candidate.getTime()) {
    candidate.setDate(candidate.getDate() + 1)
    return candidate
  }
  if (candidate.getTime() <= current.getTime()) candidate.setDate(candidate.getDate() + 1)
  return candidate
}

/**
 * Drive the schedule: one timer, replanned after every run and after every
 * settings save.
 *
 * The updater never throws into the Host: a failed run is logged and the next
 * slot is planned anyway. A state document that cannot be read also just logs
 * and retries later; the activation layer already refuses to gate from it.
 *
 * @param {object} options - updater options.
 * @param {() => Promise<object>} options.getSettings - read the current settings section.
 * @param {(mode: 'check'|'update') => Promise<object>} options.run - perform one run and return its summary.
 * @param {{warn?: Function, info?: Function, debug?: Function}} [options.logger] - logger.
 * @param {() => Date} [options.now] - clock (tests pin it).
 * @param {(fn: Function, delayMs: number) => unknown} [options.setTimer] - timer factory.
 * @param {(handle: unknown) => void} [options.clearTimer] - timer canceller.
 * @param {number} [options.retryDelayMs] - retry delay after an unreadable schedule.
 * @returns {{start: Function, stop: Function, refresh: Function, scheduledAt: () => Date|null}} updater.
 */
export function createAutoUpdater({
  getSettings,
  run,
  logger,
  now = () => new Date(),
  setTimer = (fn, delayMs) => setTimeout(fn, delayMs),
  clearTimer = (handle) => clearTimeout(handle),
  retryDelayMs = SCHEDULE_RETRY_MS,
} = {}) {
  let timer = null
  let stopped = true
  let running = false
  let scheduledAt = null

  const log = (level, message) => {
    try {
      logger?.[level]?.(message)
    } catch {
      /* a logger failure must not break the schedule */
    }
  }

  const clear = () => {
    if (timer === null) return
    clearTimer(timer)
    timer = null
  }

  const arm = (delayMs) => {
    clear()
    if (stopped) return
    const handle = setTimer(() => {
      void fire()
    }, Math.max(0, delayMs))
    // An unreferenced timer must not keep the Host process alive on shutdown.
    if (typeof handle?.unref === 'function') handle.unref()
    timer = handle
  }

  const plan = async () => {
    clear()
    scheduledAt = null
    if (stopped) return
    let settings
    try {
      settings = await getSettings()
    } catch (error) {
      log('warn', `[skill-pool] auto-update schedule unreadable: ${messageOf(error)}`)
      arm(retryDelayMs)
      return
    }
    const next = nextRunAt(settings, settings?.autoUpdateLastRun?.at, now())
    if (next === null) return
    scheduledAt = next
    arm(next.getTime() - now().getTime())
  }

  const fire = async () => {
    timer = null
    if (stopped || running) return
    running = true
    try {
      const settings = await getSettings()
      const mode = settings?.autoUpdateMode
      if (mode === 'check' || mode === 'update') {
        const summary = await run(mode)
        log(
          'info',
          `[skill-pool] auto-update ${mode}: ${summary?.checked ?? 0} checked, ${summary?.updated ?? 0} updated, ${summary?.errors ?? 0} failed`,
        )
      }
    } catch (error) {
      log('warn', `[skill-pool] auto-update run failed: ${messageOf(error)}`)
    } finally {
      running = false
    }
    await plan()
  }

  return {
    /** Begin scheduling; a no-op when already started. */
    start() {
      if (!stopped) return
      stopped = false
      void plan()
    },
    /** Cancel the timer and ignore any run that is still in flight. */
    stop() {
      stopped = true
      clear()
      scheduledAt = null
    },
    /** Re-read the settings and replan (called after a settings save). */
    refresh() {
      void plan()
    },
    /** The next due time, for diagnostics; null when nothing is scheduled. */
    scheduledAt() {
      return scheduledAt
    },
  }
}

/** Message of an unknown thrown value. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
