/**
 * The automatic-update route and the settings projection around it.
 *
 * A synthetic GitLab-like origin answers the commits API and the archive
 * endpoint, so "check only" can be proven to make no download at all and
 * "auto-pull" can be proven to install the new tree through the same batched
 * path the panel uses.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { ROUTE_PREFIX, registerWebApi } from '../src/web-api.js'
import { normalizeState, StateStore } from '../src/store.js'

const tarAvailable = spawnSync('tar', ['--version'], { stdio: 'ignore' }).status === 0

/** One skill directory inside the synthetic repository. */
async function writeSkill(projectDir, name) {
  await mkdir(join(projectDir, name), { recursive: true })
  await writeFile(
    join(projectDir, name, 'SKILL.md'),
    `---\nname: ${name}\ndescription: synthetic ${name}\n---\nbody\n`,
    'utf8',
  )
}

/**
 * Start one synthetic GitLab origin with the given branch head.
 * @param {object} options - fixture options.
 * @param {string} options.sha - commit the commits API reports.
 * @param {string} options.archivePath - tarball served by the archive endpoint.
 * @returns {Promise<{origin: string, archiveRequests: () => number, close: () => Promise<void>}>} server.
 */
async function startOrigin({ sha, archivePath }) {
  let archiveRequests = 0
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    if (url.pathname.endsWith('/repository/commits/main')) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ id: sha }))
      return
    }
    if (url.pathname.endsWith('/repository/archive.tar.gz')) {
      archiveRequests += 1
      response.writeHead(200, { 'content-type': 'application/gzip' })
      response.end(await readFile(archivePath))
      return
    }
    response.writeHead(404)
    response.end('not found')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  return {
    origin,
    archiveRequests: () => archiveRequests,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

/** One stored Git source pointing at the synthetic origin. */
function gitSource(origin, overrides = {}) {
  return {
    id: 'src_alpha',
    kind: 'git',
    label: 'group/project@main:alpha',
    url: `${origin}/group/project`,
    provider: 'gitlab',
    host: '127.0.0.1',
    project: 'group/project',
    branch: 'main',
    subdir: 'alpha',
    sha: 'synthetic-old-sha',
    skills: [],
    excluded: [],
    createdAt: '2026-11-20T00:00:00.000Z',
    ...overrides,
  }
}

/** Register the routes over a temporary Store and return a direct caller. */
async function apiHarness({ sources = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'rp-auto-update-'))
  const file = join(dir, 'state.json')
  const store = new StateStore({ file })
  await store.write(
    normalizeState({
      version: 4,
      settings: { enabled: true, mcpGate: true, gateDefaultSkills: false },
      skills: {},
      mcp: {},
      sources,
      groups: {},
    }),
  )
  const handlers = new Map()
  const services = {
    connection: {
      admit: () => ({}),
      fetch: {
        register(route) {
          handlers.set(`${route.methods[0]} ${route.path}`, route.fetch)
          return () => handlers.delete(`${route.methods[0]} ${route.path}`)
        },
      },
    },
  }
  const ctx = {
    get: (name) => services[name],
    inject: (_names, callback) => callback({ get: (name) => services[name], effect: (register) => register() }),
    effect: (register) => register(),
  }
  const registry = registerWebApi({
    ctx,
    store,
    meta: { file, version: 'test' },
    onChanged: async () => {},
    logger: { warn() {}, info() {}, debug() {} },
  })
  assert.equal(typeof registry.autoUpdate?.run, 'function')

  const call = async (method, suffix, body) => {
    const pathname = suffix.split('?')[0]
    const handler = handlers.get(`${method} ${ROUTE_PREFIX}${pathname}`)
    assert.equal(typeof handler, 'function', `route ${method} ${pathname} is registered`)
    const init = { method }
    if (body !== undefined) {
      init.headers = { 'content-type': 'application/json' }
      init.body = JSON.stringify(body)
    }
    const response = await handler(new Request(`http://dsh.invalid${ROUTE_PREFIX}${suffix}`, init))
    return { status: response.status, payload: await response.json() }
  }

  return {
    call,
    store,
    async dispose() {
      await rm(dir, { recursive: true, force: true })
    },
  }
}

/** Point the library root at the temporary home for one test. */
async function withHome(dir, run) {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
}

test('the settings route saves the schedule and the overview projects the next run', async () => {
  const api = await apiHarness()
  try {
    const daily = await api.call('POST', '/settings', {
      patch: { autoUpdateMode: 'update', autoUpdateSchedule: 'daily', autoUpdateTime: '04:30' },
    })
    assert.equal(daily.status, 200, JSON.stringify(daily.payload))
    assert.equal(daily.payload.state.settings.autoUpdateMode, 'update')
    assert.equal(daily.payload.state.settings.autoUpdateTime, '04:30')
    assert.match(daily.payload.autoUpdate.nextRunAt, /^\d{4}-\d{2}-\d{2}T/)

    const next = new Date(daily.payload.autoUpdate.nextRunAt)
    assert.ok(next.getTime() > Date.now(), 'the next daily slot is in the future')
    assert.equal(next.getHours(), 4)
    assert.equal(next.getMinutes(), 30)

    const interval = await api.call('POST', '/settings', {
      patch: { autoUpdateMode: 'check', autoUpdateSchedule: 'interval', autoUpdateIntervalHours: 12 },
    })
    assert.equal(interval.status, 200)
    const intervalNext = new Date(interval.payload.autoUpdate.nextRunAt)
    const delta = intervalNext.getTime() - Date.now()
    assert.ok(delta > 11 * 3_600_000 && delta <= 12 * 3_600_000, `~12h ahead, got ${delta}ms`)

    const overview = await api.call('GET', '')
    assert.equal(overview.status, 200)
    // Both calls project from their own clock, so only the distance matters.
    const drift = Math.abs(
      new Date(overview.payload.autoUpdate.nextRunAt).getTime() - intervalNext.getTime(),
    )
    assert.ok(drift < 5_000, `the overview projects the same interval slot (drift ${drift}ms)`)

    const off = await api.call('POST', '/settings', { patch: { autoUpdateMode: 'off' } })
    assert.equal(off.payload.autoUpdate.nextRunAt, null, 'an off schedule projects no run')
  } finally {
    await api.dispose()
  }
})

test('the settings route refuses an unsupported schedule value', async () => {
  const api = await apiHarness()
  try {
    const cases = [
      { autoUpdateMode: 'sometimes' },
      { autoUpdateSchedule: 'weekly' },
      { autoUpdateTime: '7:30' },
      { autoUpdateTime: '24:00' },
      { autoUpdateIntervalHours: 0 },
      { autoUpdateIntervalHours: 169 },
      { autoUpdateIntervalHours: '6' },
    ]
    for (const patch of cases) {
      const response = await api.call('POST', '/settings', { patch })
      assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(patch)}`)
      assert.equal(response.payload.ok, false)
    }
  } finally {
    await api.dispose()
  }
})

test('the automatic route refuses an unknown mode', async () => {
  const api = await apiHarness()
  try {
    const response = await api.call('POST', '/auto-update/run', { mode: 'pull' })
    assert.equal(response.status, 400)
    assert.equal(response.payload.error.code, 'resource-pool/bad-mode')
  } finally {
    await api.dispose()
  }
})

test('check only records the moved remote and downloads nothing', async (t) => {
  if (!tarAvailable) {
    t.skip('system tar is required for the synthetic archive fixture')
    return
  }
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'rp-auto-check-'))
  const projectDir = join(fixtureRoot, 'project-main')
  await writeSkill(projectDir, 'alpha')
  const archivePath = join(fixtureRoot, 'archive.tar.gz')
  execFileSync('tar', ['-czf', archivePath, '-C', fixtureRoot, 'project-main'])
  const origin = await startOrigin({ sha: 'synthetic-new-sha', archivePath })
  const api = await apiHarness({ sources: { src_alpha: gitSource(origin.origin) } })
  try {
    await withHome(join(fixtureRoot, 'home'), async () => {
      const response = await api.call('POST', '/auto-update/run', { mode: 'check' })
      assert.equal(response.status, 200, JSON.stringify(response.payload))
      const run = response.payload.autoUpdate
      assert.equal(run.mode, 'check')
      assert.equal(run.status, 'ok')
      assert.equal(run.checked, 1)
      assert.equal(run.updated, 0)
      assert.equal(origin.archiveRequests(), 0, 'checking must not download the tree')
      assert.equal(response.payload.results[0].status, 'update-available')

      const persisted = await api.store.read({ fresh: true })
      assert.equal(persisted.sources.src_alpha.lastCheck.status, 'update-available')
      assert.equal(persisted.sources.src_alpha.sha, 'synthetic-old-sha', 'the installed commit did not move')
      assert.equal(persisted.settings.autoUpdateLastRun.mode, 'check')
      assert.equal(persisted.settings.autoUpdateLastRun.updated, 0)
    })
  } finally {
    await api.dispose()
    await origin.close()
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('auto-pull installs the moved tree and records the run', async (t) => {
  if (!tarAvailable) {
    t.skip('system tar is required for the synthetic archive fixture')
    return
  }
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'rp-auto-pull-'))
  const projectDir = join(fixtureRoot, 'project-main')
  await writeSkill(projectDir, 'alpha')
  const archivePath = join(fixtureRoot, 'archive.tar.gz')
  execFileSync('tar', ['-czf', archivePath, '-C', fixtureRoot, 'project-main'])
  const origin = await startOrigin({ sha: 'synthetic-new-sha', archivePath })
  const api = await apiHarness({ sources: { src_alpha: gitSource(origin.origin) } })
  try {
    await withHome(join(fixtureRoot, 'home'), async () => {
      const saved = await api.call('POST', '/settings', {
        patch: { autoUpdateMode: 'update', autoUpdateSchedule: 'daily', autoUpdateTime: '03:00' },
      })
      assert.equal(saved.status, 200)

      const response = await api.call('POST', '/auto-update/run', { mode: 'update' })
      assert.equal(response.status, 200, JSON.stringify(response.payload))
      const run = response.payload.autoUpdate
      assert.equal(run.mode, 'update')
      assert.equal(run.status, 'ok')
      assert.equal(run.checked, 1)
      assert.equal(run.updated, 1)
      assert.equal(run.errors, 0)
      assert.match(run.nextRunAt, /^\d{4}-\d{2}-\d{2}T/)
      assert.equal(origin.archiveRequests(), 1, 'one repository costs one download')

      const persisted = await api.store.read({ fresh: true })
      assert.equal(persisted.sources.src_alpha.sha, 'synthetic-new-sha')
      assert.equal(persisted.sources.src_alpha.lastCheck.status, 'up-to-date')
      assert.equal(persisted.skills.alpha.enabled, true)
      assert.equal(persisted.settings.autoUpdateLastRun.updated, 1)
      assert.equal(persisted.settings.autoUpdateLastRun.mode, 'update')

      const installed = await readFile(
        join(fixtureRoot, 'home', 'resource-pool', 'library', 'skills', 'alpha', 'SKILL.md'),
        'utf8',
      )
      assert.match(installed, /name: alpha/)
    })
  } finally {
    await api.dispose()
    await origin.close()
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('the settings route saves a normalized per-domain proxy and rejects unusable input', async () => {
  const api = await apiHarness()
  try {
    const saved = await api.call('POST', '/settings', {
      patch: {
        proxyUrl: 'socks5://127.0.0.1:1080',
        proxyDomains: ' GitHub.com \n*.GitHub.com\ngithub.com\n',
      },
    })
    assert.equal(saved.status, 200, JSON.stringify(saved.payload))
    assert.equal(saved.payload.state.settings.proxyUrl, 'socks5://127.0.0.1:1080')
    assert.equal(saved.payload.state.settings.proxyDomains, 'github.com\n*.github.com')

    const envStyle = await api.call('POST', '/settings', {
      patch: {
        proxyUrl: 'HTTPS_PROXY=http://user:pass@proxy.local:8080',
        proxyDomains: 'API.GitHub.com\n*.github.com\n',
      },
    })
    assert.equal(envStyle.status, 200, JSON.stringify(envStyle.payload))
    assert.equal(envStyle.payload.state.settings.proxyUrl, 'http://user:pass@proxy.local:8080')
    assert.equal(envStyle.payload.state.settings.proxyDomains, 'api.github.com\n*.github.com')

    const overview = await api.call('GET', '')
    assert.equal(overview.status, 200)
    assert.equal(overview.payload.state.settings.proxyUrl, 'http://user:pass@proxy.local:8080')
    assert.equal(overview.payload.state.settings.proxyDomains, 'api.github.com\n*.github.com')

    const bad = await api.call('POST', '/settings', { patch: { proxyUrl: 'ftp://proxy.local:21' } })
    assert.equal(bad.status, 400)
    assert.equal(bad.payload.ok, false)
    assert.equal(bad.payload.error.code, 'resource-pool/bad-settings')
    assert.match(bad.payload.error.message, /只支持/)

    const badDomains = await api.call('POST', '/settings', {
      patch: { proxyDomains: 'https://github.com\n' },
    })
    assert.equal(badDomains.status, 400)
    assert.equal(badDomains.payload.ok, false)
    assert.equal(badDomains.payload.error.code, 'resource-pool/bad-settings')
    assert.match(badDomains.payload.error.message, /不要带协议、端口或路径/)

    const persisted = await api.store.read({ fresh: true })
    assert.equal(persisted.settings.proxyUrl, 'http://user:pass@proxy.local:8080')
    assert.equal(persisted.settings.proxyDomains, 'api.github.com\n*.github.com')

    const emptyList = await api.call('POST', '/settings', {
      patch: { proxyUrl: 'http://user:pass@proxy.local:8080', proxyDomains: '' },
    })
    assert.equal(emptyList.status, 200)
    assert.equal(emptyList.payload.state.settings.proxyDomains, '')

    const cleared = await api.call('POST', '/settings', { patch: { proxyUrl: '', proxyDomains: '' } })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.payload.state.settings.proxyUrl, '')
    assert.equal(cleared.payload.state.settings.proxyDomains, '')
  } finally {
    await api.dispose()
  }
})

test('the proxy test route validates input and reports an unreachable proxy without failing the request', async () => {
  const api = await apiHarness()
  try {
    const bad = await api.call('POST', '/proxy/test', { proxyUrl: 'ftp://proxy.local:21' })
    assert.equal(bad.status, 400)
    assert.equal(bad.payload.ok, false)
    assert.equal(bad.payload.error.code, 'resource-pool/bad-proxy')

    const empty = await api.call('POST', '/proxy/test', { proxyUrl: '' })
    assert.equal(empty.status, 400)
    assert.equal(empty.payload.error.code, 'resource-pool/bad-proxy')

    const unreachable = await api.call('POST', '/proxy/test', { proxyUrl: 'http://127.0.0.1:1' })
    assert.equal(unreachable.status, 200, JSON.stringify(unreachable.payload))
    assert.equal(unreachable.payload.ok, true)
    assert.equal(unreachable.payload.result.reachable, false)
    assert.equal(unreachable.payload.result.status, 0)
    assert.ok(unreachable.payload.result.error.length > 0)
  } finally {
    await api.dispose()
  }
})
