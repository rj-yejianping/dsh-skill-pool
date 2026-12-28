/**
 * Real ToolsService + activation probe (host-bound).
 *
 * Mounts the installed Cordis/system-prompt/tools services and drives the
 * production activation manager with a real agent scope. It injects a real
 * unregister-between-schemas-and-restrict race. No state file, profile or
 * credentials are used.
 *
 * Run: npm run test:activation
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

import { createActivation } from '../src/activation.js'
import { normalizeState, StateReadError } from '../src/store.js'

const DSH_VERSION = '0.4.0-rc.1'
/** Prefer an explicit root, then the traditional /opt install, then npm -g. */
function resolveDshRoot() {
  const candidates = [
    process.env.DSH_FEASIBILITY_ROOT,
    '/opt/dsh/lib/node_modules/@deepseek-ai/dsh',
    '/usr/local/lib/node_modules/@deepseek-ai/dsh',
  ].filter(Boolean)
  for (const candidate of candidates) {
    const manifest = join(candidate, 'package.json')
    if (!existsSync(manifest)) continue
    try {
      if (JSON.parse(readFileSync(manifest, 'utf8')).version === DSH_VERSION) return candidate
    } catch { /* keep looking */ }
  }
  return candidates[0]
}
const DSH_ROOT = resolveDshRoot()
const load = (id) => import(pathToFileURL(join(DSH_ROOT, 'node_modules', id)).href)
const [{ Context, Service }, { createScope }, { default: SystemPrompt }, { default: ToolsService }, NativeExecutor] = await Promise.all([
  load('@deepseek-ai/cordis/lib/index.js'),
  load('@deepseek-ai/dsh-scope/lib/index.js'),
  load('@deepseek-ai/dsh-system-prompt/lib/index.js'),
  load('@deepseek-ai/dsh-tools/lib/index.js'),
  load('@deepseek-ai/dsh-tool-registry-native/lib/index.js'),
])

function definition(name) {
  return {
    name,
    description: 'synthetic activation probe tool',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: {} },
      render: () => [{ type: 'text', text: name }],
    },
  }
}

function stateWith({ deny = [], allow = [], extra = [] } = {}) {
  const mcp = {}
  for (const name of [...deny, ...allow, ...extra]) {
    mcp[name] = {
      enabled: true,
      modes: deny.includes(name) || extra.includes(name) ? ['b'] : [],
      workspaces: [],
      installedAt: '2026-11-19T00:00:00.000Z',
    }
  }
  return normalizeState({
    version: 4,
    settings: { enabled: true, mcpGate: true, gateDefaultSkills: false },
    skills: {}, sources: {}, groups: {}, mcp,
  })
}

async function harness(names) {
  const root = new Context()
  class ProbeSessionProjections extends Service {
    constructor(ctx) {
      super(ctx, 'sessionProjections')
    }
    async register() {
      return { stateOf: () => undefined, readerFor: () => () => undefined, dispose: async () => {} }
    }
  }
  await root.plugin(ProbeSessionProjections)
  await root.plugin(SystemPrompt)
  await root.plugin(NativeExecutor)
  await root.plugin(ToolsService)
  const key = {}
  let hostCtx
  let scoped
  const disposers = {}
  await root.plugin({
    name: 'activation-restrict-probe',
    inject: ['tools'],
    apply(ctx) {
      hostCtx = ctx
      scoped = createScope(ctx, key)
      for (const name of names) disposers[name] = ctx.tools.register(definition(name))
    },
  })
  const agent = {
    session: { header: { agentPreset: 'a', cwd: '/workspace' } },
    ctx: scoped.ctx,
  }
  const toolsView = { getAll: () => root.tools.getAll() }
  const logger = { warn() {}, debug() {}, info() {} }
  return {
    root,
    key,
    agent,
    hostCtx,
    disposers,
    toolsView,
    logger,
    visible() {
      return root.tools.getAll(key).map((definition) => definition.name).sort()
    },
    async dispose() {
      await root.fiber.dispose()
    },
  }
}

test('real activation: an all-allowed zero-layer record gets a conservative deny on later failure', async () => {
  const h = await harness(['mcp__kb__search', 'mcp__other__x'])
  let state = stateWith({ allow: ['kb', 'other'] })
  let corrupt = false
  const activation = createActivation({
    ctx: { get: (name) => (name === 'tools' ? h.toolsView : h.root.get(name)) },
    getState: async () => {
      if (corrupt) throw new StateReadError('resource-pool/state-invalid-json', 'synthetic corrupt state')
      return state
    },
    logger: h.logger,
    libraryRoot: () => '/nonexistent-library',
  })
  try {
    await activation.applyToAgent(h.agent)
    assert.deepEqual(h.visible(), ['mcp__kb__search', 'mcp__other__x'], 'all tools allowed: no layer')

    h.hostCtx.tools.register(definition('mcp__new__x'))
    state = stateWith({ allow: ['kb', 'other'] })
    corrupt = true
    const result = await activation.applyToAgent(h.agent, { force: true, conservative: true })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'resource-pool/activation-conservative')
    assert.equal(result.conservative, true)
    assert.equal(result.underRestricted, false)
    assert.equal(result.noVisibleTools, false)
    assert.deepEqual(h.visible(), [], 'kb, other and the new tool are conservatively denied')

    activation.disposeAgent(h.agent)
    assert.deepEqual(h.visible(), ['mcp__kb__search', 'mcp__new__x', 'mcp__other__x'], 'lifecycle disposer releases the fallback')
  } finally {
    activation.disposeAll()
    await h.dispose()
  }
})

test('real activation: a raced restrict registration is deny-covered even when re-registered', async () => {
  const names = ['mcp__kb__search', 'mcp__other__x', 'mcp__third__x']
  const h = await harness(names)
  let state = stateWith({ deny: ['kb', 'other', 'third'] })
  const activation = createActivation({
    ctx: { get: (name) => (name === 'tools' ? h.toolsView : h.root.get(name)) },
    getState: async () => state,
    logger: h.logger,
    libraryRoot: () => '/nonexistent-library',
  })
  try {
    await activation.applyToAgent(h.agent)
    assert.deepEqual(h.visible(), [], 'initial per-tool denies hide all three')

    // A fourth denied tool appears; a real unregister happens between the
    // tool-list read and its restrict() call. DSH 0.4 deny accepts any name,
    // so the layer installs and still covers the re-registered name.
    state = stateWith({ deny: ['kb', 'other', 'third'], extra: ['fourth'] })
    const fourthDisposer = h.hostCtx.tools.register(definition('mcp__fourth__x'))
    const normalGetAll = h.toolsView.getAll
    let raced = false
    h.toolsView.getAll = () => {
      const schemas = normalGetAll()
      if (!raced) {
        raced = true
        fourthDisposer()
      }
      return schemas
    }
    const incomplete = await activation.applyToAgent(h.agent, { force: true })
    assert.equal(incomplete.ok, true)
    assert.equal(incomplete.underRestricted, false)
    assert.equal(incomplete.overRestricted, false, 'old names are visible and still denied, so this is not over-restriction')
    assert.deepEqual(h.visible(), [], 'old and successful layers still hide everything currently registered')

    // Re-register the raced tool: the already-installed deny layer covers it.
    h.hostCtx.tools.register(definition('mcp__fourth__x'))
    h.toolsView.getAll = normalGetAll
    assert.deepEqual(h.visible(), [], 'the deny layer covers a re-registered raced name')
    const recovered = await activation.applyToAgent(h.agent, { force: true })
    assert.equal(recovered.degraded, undefined)
    assert.deepEqual(h.visible(), [], 'all four denied after convergence')

    activation.disposeAgent(h.agent)
    assert.deepEqual(h.visible(), ['mcp__fourth__x', 'mcp__kb__search', 'mcp__other__x', 'mcp__third__x'])
  } finally {
    activation.disposeAll()
    await h.dispose()
  }
})


test('real activation: all-allowed -> raced deny still covers a re-registered tool', async () => {
  const h = await harness(['mcp__kb__search'])
  const allAllowed = stateWith({ allow: ['kb'] })
  let state = allAllowed
  const activation = createActivation({
    ctx: { get: (name) => (name === 'tools' ? h.toolsView : h.root.get(name)) },
    getState: async () => state,
    logger: h.logger,
    libraryRoot: () => '/nonexistent-library',
  })
  try {
    await activation.applyToAgent(h.agent)
    assert.deepEqual(h.visible(), ['mcp__kb__search'])

    // A new denied tool appears and is unregistered between schemas()/restrict().
    state = stateWith({ allow: ['kb'], extra: ['fourth'] })
    const fourth = h.hostCtx.tools.register(definition('mcp__fourth__x'))
    const normalGetAll = h.toolsView.getAll
    let raced = false
    h.toolsView.getAll = () => {
      const schemas = normalGetAll()
      if (!raced) {
        raced = true
        fourth()
      }
      return schemas
    }
    const incomplete = await activation.applyToAgent(h.agent, { force: true })
    assert.equal(incomplete.ok, true)
    assert.equal(incomplete.underRestricted, false)
    assert.deepEqual(h.visible(), ['mcp__kb__search'])

    h.hostCtx.tools.register(definition('mcp__fourth__x'))
    h.toolsView.getAll = normalGetAll
    assert.deepEqual(h.visible(), ['mcp__kb__search'], 'the deny layer covers the re-registered raced name')

    await activation.applyToAgent(h.agent, { force: true })
    assert.deepEqual(h.visible(), ['mcp__kb__search'], 'retry converges and denies the raced tool while kb remains allowed')
  } finally {
    activation.disposeAgent(h.agent)
    await h.dispose()
  }
})

test('real activation: two scopes are independent and a scope-local tool bypasses global deny (OBSERVED GAP)', async () => {
  const h = await harness(['mcp__kb__search'])
  const key2 = {}
  const scoped2 = createScope(h.hostCtx, key2)
  const agent2 = { session: { header: { agentPreset: 'a', cwd: '/workspace' } }, ctx: scoped2.ctx }
  // Register a scope-local tool in scope 2; scoped registrations are exempt
  // from tools.restrict (documented limitation).
  scoped2.ctx.tools.register(definition('mcp__local__x'))
  const state = stateWith({ deny: ['kb'] })
  const activation = createActivation({
    ctx: { get: (name) => (name === 'tools' ? h.toolsView : h.root.get(name)) },
    getState: async () => state,
    logger: h.logger,
    libraryRoot: () => '/nonexistent-library',
  })
  try {
    await activation.applyToAgent(h.agent)
    await activation.applyToAgent(agent2)
    assert.deepEqual(h.root.tools.getAll(h.key).map((definition) => definition.name), [], 'agent 1 global deny')
    assert.deepEqual(
      h.root.tools.getAll(key2).map((definition) => definition.name),
      ['mcp__local__x'],
      'OBSERVED GAP: scope-local registration remains visible despite global deny',
    )
  } finally {
    activation.disposeAgent(h.agent)
    activation.disposeAgent(agent2)
    await h.dispose()
  }
})

test('real activation: a partial under-restriction refreshes conservatively on a later corrupt state', async () => {
  const h = await harness(['mcp__kb__search'])
  let state = stateWith({ allow: ['kb'] })
  let corrupt = false
  const activation = createActivation({
    ctx: { get: (name) => (name === 'tools' ? h.toolsView : h.root.get(name)) },
    getState: async () => {
      if (corrupt) throw new StateReadError('resource-pool/state-invalid-json', 'synthetic corrupt')
      return state
    },
    logger: h.logger,
    libraryRoot: () => '/nonexistent-library',
  })
  try {
    await activation.applyToAgent(h.agent)
    assert.deepEqual(h.visible(), ['mcp__kb__search'])

    state = stateWith({ allow: ['kb'], extra: ['newa', 'newb'] })
    h.hostCtx.tools.register(definition('mcp__newa__x'))
    const newb = h.hostCtx.tools.register(definition('mcp__newb__x'))
    // DSH 0.4 deny accepts an unregistered name, so the old race no longer
    // makes restrict() fail. Inject one real layer-registration failure for
    // newb instead to exercise the partial under-restriction path.
    const toolsProto = Object.getPrototypeOf(h.agent.ctx.tools)
    const originalRestrict = toolsProto.restrict
    let failNewb = true
    toolsProto.restrict = function patchedRestrict(filter) {
      if (failNewb && Array.isArray(filter?.deny) && filter.deny.includes('mcp__newb__x')) {
        failNewb = false
        throw new Error('synthetic restrict failure')
      }
      return originalRestrict.call(this, filter)
    }
    const normalGetAll = h.toolsView.getAll
    let raced = false
    h.toolsView.getAll = () => {
      const schemas = normalGetAll()
      if (!raced) {
        raced = true
        newb()
      }
      return schemas
    }
    const incomplete = await activation.applyToAgent(h.agent, { force: true })
    toolsProto.restrict = originalRestrict
    assert.equal(incomplete.code, 'resource-pool/activation-incomplete')
    assert.deepEqual(h.visible(), ['mcp__kb__search'])

    // File breaks; newb is re-registered and a new tool appears. The retained
    // under-restriction must trigger a conservative refresh covering all three.
    corrupt = true
    h.hostCtx.tools.register(definition('mcp__newb__x'))
    h.hostCtx.tools.register(definition('mcp__newc__x'))
    h.toolsView.getAll = normalGetAll
    const refreshed = await activation.applyToAgent(h.agent, { force: true, conservative: true })
    assert.equal(refreshed.code, 'resource-pool/activation-conservative')
    assert.deepEqual(h.visible(), [], 'all currently visible MCP tools are conservatively denied')
  } finally {
    activation.disposeAgent(h.agent)
    await h.dispose()
  }
})


test('real activation: overRestricted is true only for genuinely invisible/allowed old names', async () => {
  const h = await harness(['mcp__kb__search', 'mcp__other__x'])
  const state = stateWith({ deny: ['kb', 'other'] })
  const activation = createActivation({
    ctx: { get: (name) => (name === 'tools' ? h.toolsView : h.root.get(name)) },
    getState: async () => state,
    logger: h.logger,
    libraryRoot: () => '/nonexistent-library',
  })
  try {
    await activation.applyToAgent(h.agent)
    assert.deepEqual(h.visible(), [])
    // Unregister other; its old deny layer now covers an invisible name.
    h.disposers['mcp__other__x']()
    const over = await activation.applyToAgent(h.agent, { force: true })
    assert.equal(over.overRestricted, true)
    assert.equal(over.underRestricted, false)
    // Re-register other without retry: old layer keeps it hidden.
    h.hostCtx.tools.register(definition('mcp__other__x'))
    assert.deepEqual(h.visible(), [])
    const clean = await activation.applyToAgent(h.agent, { force: true })
    assert.equal(clean.overRestricted, false)
    assert.equal(clean.degraded, undefined)
  } finally {
    activation.disposeAgent(h.agent)
    await h.dispose()
  }
})

test('real activation: structural fallback failure is flagged fallbackFailed', async () => {
  const h = await harness(['mcp__kb__search'])
  let state = stateWith({ allow: ['kb'] })
  let corrupt = false
  const activation = createActivation({
    ctx: { get: (name) => (name === 'tools' ? h.toolsView : h.root.get(name)) },
    getState: async () => {
      if (corrupt) throw new StateReadError('resource-pool/state-invalid-json', 'synthetic corrupt')
      return state
    },
    logger: h.logger,
    libraryRoot: () => '/nonexistent-library',
  })
  try {
    await activation.applyToAgent(h.agent)
    corrupt = true
    const normalGetAll = h.toolsView.getAll
    h.toolsView.getAll = () => {
      throw new Error('tool surface lost')
    }
    const result = await activation.applyToAgent(h.agent, { force: true, conservative: true })
    assert.equal(result.fallbackFailed, true)
    assert.equal(result.retainedOldGate, false)
    assert.equal(result.ok, false)
    h.toolsView.getAll = normalGetAll
    void state
  } finally {
    activation.disposeAgent(h.agent)
    await h.dispose()
  }
})
