/**
 * Real `/source/update-all` route against a synthetic local GitLab-like server.
 *
 * The point of the batched route is that several imports of one repository cost
 * one download instead of one each: the archive endpoint below counts how many
 * times it is asked. A missing sub-directory must fail only its own source, so a
 * typo in one import cannot hold back its siblings.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { registerWebApi, ROUTE_PREFIX } from '../src/web-api.js'
import { StateStore, normalizeState } from '../src/store.js'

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

test('source/update-all clones one repository once and isolates a missing sub-directory', async (t) => {
  if (!tarAvailable) {
    t.skip('system tar is required for the synthetic GitLab archive fixture')
    return
  }
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'rp-batch-git-'))
  const projectDir = join(fixtureRoot, 'project-main')
  await writeSkill(projectDir, 'alpha')
  await writeSkill(projectDir, 'beta')
  execFileSync('tar', ['-czf', join(fixtureRoot, 'archive.tar.gz'), '-C', fixtureRoot, 'project-main'])

  let archiveRequests = 0
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    if (url.pathname.endsWith('/repository/commits/main')) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ id: 'synthetic-new-sha' }))
      return
    }
    if (url.pathname.endsWith('/repository/archive.tar.gz')) {
      archiveRequests += 1
      response.writeHead(200, { 'content-type': 'application/gzip' })
      response.end(await readFile(join(fixtureRoot, 'archive.tar.gz')))
      return
    }
    response.writeHead(404)
    response.end('not found')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`

  const dir = await mkdtemp(join(tmpdir(), 'rp-batch-state-'))
  const file = join(dir, 'state.json')
  const store = new StateStore({ file })
  const source = (id, subdir) => ({
    id,
    kind: 'git',
    label: `group/project@main:${subdir}`,
    url: `${origin}/group/project`,
    provider: 'gitlab',
    host: `127.0.0.1:${server.address().port}`,
    project: 'group/project',
    branch: 'main',
    subdir,
    sha: 'synthetic-old-sha',
    skills: [],
    excluded: [],
    createdAt: '2026-11-20T00:00:00.000Z',
  })
  await store.write(normalizeState({
    version: 4,
    settings: { enabled: true, mcpGate: true, gateDefaultSkills: false },
    sources: {
      src_alpha: source('src_alpha', 'alpha'),
      src_beta: source('src_beta', 'beta'),
      src_missing: source('src_missing', 'nope'),
    },
    groups: {},
    skills: {},
    mcp: {},
  }))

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
  registerWebApi({
    ctx, store, meta: { file, version: 'review' },
    onChanged: async () => {},
    logger: { warn() {}, info() {}, debug() {} },
  })
  const call = async (method, suffix, body) => {
    const pathname = suffix.split('?')[0]
    const handler = handlers.get(`${method} ${ROUTE_PREFIX}${pathname}`)
    const init = { method }
    if (body !== undefined) {
      init.headers = { 'content-type': 'application/json' }
      init.body = JSON.stringify(body)
    }
    const response = await handler(new Request(`http://dsh.invalid${ROUTE_PREFIX}${suffix}`, init))
    return { status: response.status, payload: await response.json() }
  }

  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    const update = await call('POST', '/source/update-all', { ids: ['src_alpha', 'src_beta', 'src_missing'] })
    assert.equal(update.status, 200, JSON.stringify(update.payload))
    const results = new Map(update.payload.results.map((row) => [row.id, row]))

    assert.equal(results.get('src_alpha').changed, true)
    assert.deepEqual(results.get('src_alpha').installed, ['alpha'])
    assert.equal(results.get('src_beta').changed, true)
    assert.deepEqual(results.get('src_beta').installed, ['beta'])
    // A sub-directory that does not exist fails only its own source.
    assert.match(results.get('src_missing').error, /子目录 nope 在 main 上不存在/)
    assert.equal(results.get('src_missing').changed, false)

    assert.equal(archiveRequests, 1, 'three sources of one repository must cost one download')

    const state = update.payload.state
    assert.equal(state.skills.alpha.enabled, true)
    assert.equal(state.skills.beta.enabled, true)
    assert.equal(state.sources.src_alpha.sha, 'synthetic-new-sha')
    assert.equal(state.sources.src_missing.lastCheck.status, 'error')
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await new Promise((resolve) => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})
