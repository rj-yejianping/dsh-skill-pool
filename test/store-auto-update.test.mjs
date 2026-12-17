/**
 * The automatic-update fields of the settings section.
 *
 * The important guarantee is backward compatibility: a document written before
 * this feature must stay readable (normalization fills the defaults), while a
 * hand-edited value that could change behaviour must be rejected on read rather
 * than silently repaired.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  applySettingsPatch,
  defaultSettings,
  normalizeReadableState,
  normalizeState,
  recordAutoUpdateRun,
  StateReadError,
} from '../src/store.js'

/** A complete v4 document written by the version before this feature. */
function legacyDocument(overrides = {}) {
  return {
    version: 4,
    settings: { enabled: true, mcpGate: true, gateDefaultSkills: false },
    skills: {},
    mcp: {},
    sources: {},
    groups: {},
    ...overrides,
  }
}

test('a fresh document carries the schedule defaults and schedules nothing', () => {
  const settings = defaultSettings()
  assert.equal(settings.autoUpdateMode, 'off')
  assert.equal(settings.autoUpdateSchedule, 'daily')
  assert.equal(settings.autoUpdateTime, '03:00')
  assert.equal(settings.autoUpdateIntervalHours, 6)
  assert.equal(settings.autoUpdateLastRun, undefined)
})

test('a document from before the feature stays readable and gains the defaults', () => {
  const state = normalizeReadableState(legacyDocument())
  assert.equal(state.settings.enabled, true)
  assert.equal(state.settings.autoUpdateMode, 'off')
  assert.equal(state.settings.autoUpdateSchedule, 'daily')
  assert.equal(state.settings.autoUpdateTime, '03:00')
  assert.equal(state.settings.autoUpdateIntervalHours, 6)
})

test('valid schedule fields survive a read unchanged', () => {
  const state = normalizeReadableState(
    legacyDocument({
      settings: {
        enabled: true,
        mcpGate: true,
        gateDefaultSkills: false,
        autoUpdateMode: 'update',
        autoUpdateSchedule: 'interval',
        autoUpdateTime: '23:45',
        autoUpdateIntervalHours: 12,
      },
    }),
  )
  assert.equal(state.settings.autoUpdateMode, 'update')
  assert.equal(state.settings.autoUpdateSchedule, 'interval')
  assert.equal(state.settings.autoUpdateTime, '23:45')
  assert.equal(state.settings.autoUpdateIntervalHours, 12)
})

test('an unsupported mode, schedule, clock time or interval is refused on read', () => {
  const withSettings = (patch) =>
    legacyDocument({ settings: { enabled: true, mcpGate: true, gateDefaultSkills: false, ...patch } })
  assert.throws(() => normalizeReadableState(withSettings({ autoUpdateMode: 'sometimes' })), StateReadError)
  assert.throws(() => normalizeReadableState(withSettings({ autoUpdateSchedule: 'weekly' })), StateReadError)
  assert.throws(() => normalizeReadableState(withSettings({ autoUpdateTime: '25:00' })), StateReadError)
  assert.throws(() => normalizeReadableState(withSettings({ autoUpdateTime: '3:00' })), StateReadError)
  assert.throws(() => normalizeReadableState(withSettings({ autoUpdateIntervalHours: 0 })), StateReadError)
  assert.throws(() => normalizeReadableState(withSettings({ autoUpdateIntervalHours: 169 })), StateReadError)
  assert.throws(() => normalizeReadableState(withSettings({ autoUpdateIntervalHours: '6' })), StateReadError)
  assert.throws(
    () =>
      normalizeReadableState(
        withSettings({ autoUpdateLastRun: { at: new Date().toISOString(), status: 'fine' } }),
      ),
    StateReadError,
  )
})

test('applySettingsPatch edits the schedule and ignores unusable values', () => {
  const base = normalizeReadableState(legacyDocument())
  const patched = applySettingsPatch(base, {
    autoUpdateMode: 'check',
    autoUpdateSchedule: 'interval',
    autoUpdateTime: '07:30',
    autoUpdateIntervalHours: 3,
  })
  assert.equal(patched.settings.autoUpdateMode, 'check')
  assert.equal(patched.settings.autoUpdateSchedule, 'interval')
  assert.equal(patched.settings.autoUpdateTime, '07:30')
  assert.equal(patched.settings.autoUpdateIntervalHours, 3)

  const unchanged = applySettingsPatch(patched, {
    autoUpdateMode: 'always',
    autoUpdateSchedule: 'hourly',
    autoUpdateTime: '7:30',
    autoUpdateIntervalHours: 'soon',
  })
  assert.equal(unchanged.settings.autoUpdateMode, 'check')
  assert.equal(unchanged.settings.autoUpdateSchedule, 'interval')
  assert.equal(unchanged.settings.autoUpdateTime, '07:30')
  assert.equal(unchanged.settings.autoUpdateIntervalHours, 3)
})

test('the interval is clamped to whole hours inside the supported range', () => {
  const base = normalizeReadableState(legacyDocument())
  assert.equal(applySettingsPatch(base, { autoUpdateIntervalHours: 0.4 }).settings.autoUpdateIntervalHours, 1)
  assert.equal(applySettingsPatch(base, { autoUpdateIntervalHours: 500 }).settings.autoUpdateIntervalHours, 168)
  assert.equal(applySettingsPatch(base, { autoUpdateIntervalHours: 2.6 }).settings.autoUpdateIntervalHours, 3)
})

test('a settings patch never overwrites the last-run record', () => {
  const base = normalizeReadableState(legacyDocument())
  const withRun = recordAutoUpdateRun(base, {
    at: '2026-11-30T01:00:00.000Z',
    mode: 'update',
    status: 'ok',
    checked: 3,
    updated: 1,
    errors: 0,
  })
  const patched = applySettingsPatch(withRun, {
    autoUpdateMode: 'check',
    autoUpdateLastRun: { at: '2030-01-01T00:00:00.000Z', mode: 'check', status: 'error' },
  })
  assert.equal(patched.settings.autoUpdateLastRun.at, '2026-11-30T01:00:00.000Z')
  assert.equal(patched.settings.autoUpdateLastRun.updated, 1)
})

test('recordAutoUpdateRun normalizes counters and the outcome status', () => {
  const state = recordAutoUpdateRun(normalizeState(legacyDocument()), {
    at: '2026-11-30T01:00:00.000Z',
    mode: 'update',
    status: 'partial',
    checked: '2.9',
    updated: -1,
    errors: 1.7,
  })
  assert.deepEqual(state.settings.autoUpdateLastRun, {
    at: '2026-11-30T01:00:00.000Z',
    mode: 'update',
    status: 'partial',
    checked: 2,
    updated: 0,
    errors: 1,
    error: '',
  })
})

test('per-domain proxy settings default to direct and round-trip through state patches', () => {
  assert.equal(defaultSettings().proxyUrl, '')
  assert.equal(defaultSettings().proxyDomains, '')
  const legacy = normalizeReadableState(legacyDocument())
  assert.equal(legacy.settings.proxyUrl, '')
  assert.equal(legacy.settings.proxyDomains, '')

  const state = normalizeState(
    legacyDocument({
      settings: {
        enabled: true,
        mcpGate: true,
        gateDefaultSkills: false,
        proxyUrl: 'socks5://127.0.0.1:1080',
        proxyDomains: ' GitHub.com \n*.GitHub.com\ngithub.com\n',
      },
    }),
  )
  assert.equal(state.settings.proxyUrl, 'socks5://127.0.0.1:1080')
  assert.equal(state.settings.proxyDomains, 'github.com\n*.github.com')
  const patched = applySettingsPatch(state, {
    proxyUrl: 'HTTP_PROXY=http://user:pass@proxy.local:8080',
    proxyDomains: 'api.github.com\n',
  })
  assert.equal(patched.settings.proxyUrl, 'http://user:pass@proxy.local:8080')
  assert.equal(patched.settings.proxyDomains, 'api.github.com')
  const cleared = applySettingsPatch(patched, { proxyUrl: '', proxyDomains: '' })
  assert.equal(cleared.settings.proxyUrl, '')
  assert.equal(cleared.settings.proxyDomains, '')

  // The retired single-proxy field is ignored and dropped, never migrated.
  const retired = normalizeReadableState(
    legacyDocument({
      settings: { enabled: true, mcpGate: true, gateDefaultSkills: false, proxy: 'socks5://127.0.0.1:1080' },
    }),
  )
  assert.equal(Object.hasOwn(retired.settings, 'proxy'), false)
  assert.equal(retired.settings.proxyUrl, '')
})

test('unreadable proxy settings are refused on read instead of silently enabled', () => {
  const document = legacyDocument({
    settings: { enabled: true, mcpGate: true, gateDefaultSkills: false, proxyUrl: 'ftp://proxy.local:21' },
  })
  assert.throws(() => normalizeReadableState(document), StateReadError)
  const badDomains = legacyDocument({
    settings: { enabled: true, mcpGate: true, gateDefaultSkills: false, proxyDomains: 'https://github.com' },
  })
  assert.throws(() => normalizeReadableState(badDomains), StateReadError)
  const nonString = legacyDocument({
    settings: { enabled: true, mcpGate: true, gateDefaultSkills: false, proxyUrl: 42 },
  })
  assert.throws(() => normalizeReadableState(nonString), StateReadError)
  const nonStringDomains = legacyDocument({
    settings: { enabled: true, mcpGate: true, gateDefaultSkills: false, proxyDomains: 42 },
  })
  assert.throws(() => normalizeReadableState(nonStringDomains), StateReadError)
})
