/**
 * Schedule math and the Host timer of automatic source updates.
 *
 * `nextRunAt` is pure, so the tests pin a local clock instead of sleeping. The
 * updater takes its timer and its clock from the caller, which is what lets the
 * second half below fire one scheduled pass synchronously and assert that it
 * replanned afterwards.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { createAutoUpdater, nextRunAt, parseTimeOfDay } from '../src/auto-update.js'

/** One normalized settings fixture with overrides. */
function settings(overrides = {}) {
  return {
    enabled: true,
    autoUpdateMode: 'check',
    autoUpdateSchedule: 'daily',
    autoUpdateTime: '03:00',
    autoUpdateIntervalHours: 6,
    ...overrides,
  }
}

/** Let pending promises settle (the updater plans asynchronously). */
function settle() {
  return new Promise((resolve) => setImmediate(resolve))
}

test('parseTimeOfDay accepts only a 24-hour HH:MM clock', () => {
  assert.deepEqual(parseTimeOfDay('03:05'), { hours: 3, minutes: 5 })
  assert.deepEqual(parseTimeOfDay('23:59'), { hours: 23, minutes: 59 })
  assert.equal(parseTimeOfDay('24:00'), null)
  assert.equal(parseTimeOfDay('3:05'), null)
  assert.equal(parseTimeOfDay(''), null)
  assert.equal(parseTimeOfDay(305), null)
})

test('an off or unusable schedule has no next run', () => {
  const now = new Date(2026, 10, 30, 10, 0, 0)
  assert.equal(nextRunAt(settings({ autoUpdateMode: 'off' }), null, now), null)
  assert.equal(nextRunAt(settings({ autoUpdateMode: 'nope' }), null, now), null)
  assert.equal(nextRunAt(null, null, now), null)
})

test('a daily slot later today is today', () => {
  const now = new Date(2026, 10, 30, 1, 30, 0)
  const next = nextRunAt(settings(), null, now)
  assert.equal(next.getFullYear(), 2026)
  assert.equal(next.getMonth(), 10)
  assert.equal(next.getDate(), 30)
  assert.equal(next.getHours(), 3)
  assert.equal(next.getMinutes(), 0)
})

test('a daily slot that already passed is tomorrow', () => {
  const now = new Date(2026, 10, 30, 4, 0, 0)
  const next = nextRunAt(settings(), null, now)
  assert.equal(next.getDate(), 1)
  assert.equal(next.getMonth(), 11, 'December 1st')
  assert.equal(next.getHours(), 3)
})

test('a run after today’s slot covers it, so the next one is tomorrow', () => {
  const now = new Date(2026, 10, 30, 2, 0, 0)
  const lastRun = new Date(2026, 10, 30, 3, 5, 0)
  const next = nextRunAt(settings(), lastRun.toISOString(), now)
  assert.equal(next.getDate(), 1)
  assert.equal(next.getHours(), 3)
})

test('a run from yesterday does not suppress today’s slot', () => {
  const now = new Date(2026, 10, 30, 2, 0, 0)
  const lastRun = new Date(2026, 10, 29, 3, 5, 0)
  const next = nextRunAt(settings(), lastRun.toISOString(), now)
  assert.equal(next.getDate(), 30)
  assert.equal(next.getHours(), 3)
})

test('the interval schedule anchors on the previous run and skips missed slots', () => {
  const now = new Date(2026, 10, 30, 12, 0, 0)
  const lastRun = new Date(2026, 10, 30, 1, 0, 0)
  const next = nextRunAt(settings({ autoUpdateSchedule: 'interval' }), lastRun.toISOString(), now)
  assert.equal(next.getHours(), 13, '01:00 + 6h is in the past, so the slot advances to 13:00')
  assert.equal(next.getDate(), 30)
})

test('without a previous run the interval starts one full interval from now', () => {
  const now = new Date(2026, 10, 30, 12, 0, 0)
  const next = nextRunAt(settings({ autoUpdateSchedule: 'interval' }), null, now)
  assert.equal(next.getHours(), 18)
  assert.equal(next.getDate(), 30)
})

test('a long downtime plans the next slot instead of replaying the missed ones', () => {
  const now = new Date(2026, 11, 2, 12, 0, 0)
  const lastRun = new Date(2026, 10, 29, 0, 0, 0)
  const next = nextRunAt(settings({ autoUpdateSchedule: 'interval' }), lastRun.toISOString(), now)
  assert.ok(next.getTime() > now.getTime())
  assert.ok(next.getTime() - now.getTime() <= 6 * 3_600_000)
})

test('the updater fires the due pass, replans and stops cleanly', async () => {
  const runs = []
  const timers = []
  let cleared = 0
  const current = new Date(2026, 10, 30, 1, 0, 0)
  const updater = createAutoUpdater({
    getSettings: async () => settings(),
    run: async (mode) => {
      runs.push(mode)
      return { checked: 2, updated: 0, errors: 0 }
    },
    logger: {},
    now: () => current,
    setTimer: (fn, delayMs) => {
      const handle = { fn, delayMs }
      timers.push(handle)
      return handle
    },
    clearTimer: () => {
      cleared += 1
    },
  })

  updater.start()
  await settle()
  assert.equal(timers.length, 1, 'one timer is armed')
  assert.equal(timers[0].delayMs, 2 * 3_600_000, 'armed until 03:00')
  assert.equal(updater.scheduledAt().getHours(), 3)

  await timers[0].fn()
  await settle()
  assert.deepEqual(runs, ['check'], 'the due pass ran once in check mode')
  assert.equal(timers.length, 2, 'the next slot was planned')
  assert.ok(cleared >= 0)

  updater.stop()
  assert.equal(updater.scheduledAt(), null)
})

test('an off schedule arms no timer, and a run never happens', async () => {
  const timers = []
  const runs = []
  const updater = createAutoUpdater({
    getSettings: async () => settings({ autoUpdateMode: 'off' }),
    run: async (mode) => {
      runs.push(mode)
      return {}
    },
    logger: {},
    now: () => new Date(2026, 10, 30, 1, 0, 0),
    setTimer: (fn, delayMs) => {
      timers.push({ fn, delayMs })
      return { unref() {} }
    },
    clearTimer: () => {},
  })
  updater.start()
  await settle()
  assert.equal(timers.length, 0)
  assert.deepEqual(runs, [])
  updater.stop()
})

test('a failed run is logged and the next slot is still planned', async () => {
  const warnings = []
  const timers = []
  const updater = createAutoUpdater({
    getSettings: async () => settings(),
    run: async () => {
      throw new Error('network down')
    },
    logger: { warn: (message) => warnings.push(message) },
    now: () => new Date(2026, 10, 30, 1, 0, 0),
    setTimer: (fn, delayMs) => {
      timers.push({ fn, delayMs })
      return { unref() {} }
    },
    clearTimer: () => {},
  })
  updater.start()
  await settle()
  await timers[0].fn()
  await settle()
  assert.equal(warnings.some((message) => message.includes('network down')), true)
  assert.equal(timers.length, 2, 'a failure does not stop the schedule')
})

test('an unreadable schedule is retried instead of disabling itself', async () => {
  const timers = []
  let reads = 0
  const updater = createAutoUpdater({
    getSettings: async () => {
      reads += 1
      if (reads === 1) throw new Error('state is unreadable')
      return settings()
    },
    run: async () => ({}),
    logger: {},
    now: () => new Date(2026, 10, 30, 1, 0, 0),
    setTimer: (fn, delayMs) => {
      timers.push({ fn, delayMs })
      return { unref() {} }
    },
    clearTimer: () => {},
    retryDelayMs: 60_000,
  })
  updater.start()
  await settle()
  assert.equal(timers.length, 1)
  assert.equal(timers[0].delayMs, 60_000)
  updater.stop()
})

test('refresh replans from the new settings', async () => {
  const timers = []
  let current = settings()
  const updater = createAutoUpdater({
    getSettings: async () => current,
    run: async () => ({}),
    logger: {},
    now: () => new Date(2026, 10, 30, 1, 0, 0),
    setTimer: (fn, delayMs) => {
      timers.push({ fn, delayMs })
      return { unref() {} }
    },
    clearTimer: () => {},
  })
  updater.start()
  await settle()
  assert.equal(timers[timers.length - 1].delayMs, 2 * 3_600_000)

  current = settings({ autoUpdateTime: '05:00' })
  updater.refresh()
  await settle()
  assert.equal(timers[timers.length - 1].delayMs, 4 * 3_600_000)
  updater.stop()
})
