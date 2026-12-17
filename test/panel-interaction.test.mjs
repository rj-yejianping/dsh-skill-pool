/**
 * Synthetic real-Panel render harness (no browser, no live state).
 *
 * Implements a tiny React hooks runtime good enough for the production Panel
 * body: persistent state/refs, stable useCallback slots, effect-on-dependency
 * change, and synchronous re-render on setState. All network is stubbed.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

let captured
globalThis.window = {
  __ModuleLoader__: { load(spec) { captured = spec } },
}

const runtime = {
  cursor: 0,
  states: [],
  refs: [],
  callbacks: [],
  effects: [],
  rendering: false,
  pending: false,
  render: null,
}

function scheduleRender() {
  runtime.pending = true
  if (runtime.rendering) return
  queueMicrotask(() => {
    if (!runtime.pending || runtime.render === null) return
    runtime.pending = false
    runtime.render()
  })
}

function depsChanged(a, b) {
  if (!a || !b || a.length !== b.length) return true
  return a.some((value, index) => !Object.is(value, b[index]))
}

const React = {
  createElement: (type, props, ...children) => ({
    type,
    props: { ...(props || {}), children: children.flat(Infinity) },
  }),
  useState(initial) {
    const index = runtime.cursor++
    if (!(index in runtime.states)) {
      runtime.states[index] = typeof initial === 'function' ? initial() : initial
    }
    return [
      runtime.states[index],
      (value) => {
        runtime.states[index] = typeof value === 'function' ? value(runtime.states[index]) : value
        scheduleRender()
      },
    ]
  },
  useEffect(effect, deps) {
    const index = runtime.cursor++
    const previous = runtime.effects[index]
    if (previous && !depsChanged(previous.deps, deps)) return
    if (previous && typeof previous.cleanup === 'function') previous.cleanup()
    runtime.effects[index] = { deps: deps || [], cleanup: undefined }
    const cleanup = effect()
    runtime.effects[index].cleanup = cleanup
  },
  useCallback(fn) {
    const index = runtime.cursor++
    if (!runtime.callbacks[index]) runtime.callbacks[index] = fn
    return runtime.callbacks[index]
  },
  useMemo(fn) {
    runtime.cursor++
    return fn()
  },
  useRef(current) {
    const index = runtime.cursor++
    if (!runtime.refs[index]) runtime.refs[index] = { current }
    return runtime.refs[index]
  },
  Fragment: Symbol('Fragment'),
}

await import('../client.js')

const plugin = captured.factory((id) => {
  if (id === 'react') return React
  throw new Error(`unexpected client require: ${id}`)
})

let Panel
plugin.apply({
  slots: {
    inject: (_name, callback) => callback(),
    register: (_spec, component) => { Panel = component },
  },
})

// ---------------------------------------------------------------- UI helpers

function walk(node, visit) {
  if (node === null || node === undefined || typeof node === 'boolean') return
  if (Array.isArray(node)) { for (const child of node) walk(child, visit); return }
  if (typeof node === 'string' || typeof node === 'number') { visit({ text: String(node) }); return }
  visit(node)
  if (node.props && node.props.children) walk(node.props.children, visit)
}

function textOf(node) {
  const parts = []
  walk(node, (entry) => { if (entry.text !== undefined) parts.push(entry.text) })
  return parts.join(' ')
}

function findAll(root, predicate) {
  const out = []
  walk(root, (node) => { if (node && !node.text && predicate(node)) out.push(node) })
  return out
}

function byText(root, exact) {
  return findAll(root, (node) => textOf(node).trim() === exact)
}

function click(node, text) {
  assert.equal(typeof node.props.onClick, 'function', `clickable: ${text}`)
  node.props.onClick({ currentTarget: { blur() {} }, target: {}, stopPropagation() {} })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ------------------------------------------------------------- network stub

const calls = []
/** Bodies POSTed to `/mcp/update`, in order. */
const updates = []
let boardState = {
  version: 4,
  settings: { enabled: true, mcpGate: true, gateDefaultSkills: false },
  skills: {
    shared: {
      enabled: true, modes: [], workspaces: [], modesFrom: 'group', workspacesFrom: 'group',
      sourceId: 'src_a', installedAt: '2026-11-18T00:00:00.000Z',
    },
  },
  mcp: {
    kb: { enabled: true, modes: [], workspaces: [], installedAt: '2026-11-18T00:00:00.000Z' },
  },
  sources: {
    src_a: {
      id: 'src_a', kind: 'git', label: 'example/project@main',
      url: 'https://github.com/example/project', provider: 'github', project: 'example/project',
      branch: 'main', subdir: '', skills: ['shared'], excluded: [], createdAt: '2026-11-18T00:00:00.000Z',
    },
  },
  groups: {
    'repo:example/project': {
      key: 'repo:example/project', kind: 'repo', enabled: true,
      modes: ['standard'], workspaces: ['/workspace'],
    },
  },
}

function boardPayload() {
  return {
    ok: true,
    state: boardState,
    inventory: {
      skills: [{
        name: 'shared', description: 'synthetic skill', path: '/tmp/shared', dir: '/tmp/shared',
        missing: false, sourceId: 'src_a', sourceLabel: 'example/project',
        groupKey: 'repo:example/project', groupName: 'example/project',
        enabled: true, modes: [], workspaces: [], modesFrom: 'group', workspacesFrom: 'group',
        effectiveModes: ['standard'], effectiveWorkspaces: ['/workspace'],
        installedAt: '2026-11-18T00:00:00.000Z', modelInvocable: true,
      }],
      nativeSkills: [],
      mcp: [{ server: 'kb', tools: ['mcp__kb__search'], toolCount: 1, managed: true, entryId: 'rp-kb', enabled: true, modes: [], workspaces: [] }],
      modes: [{ id: 'standard', name: 'Standard' }, { id: 'ptc', name: 'PTC' }],
      workspaces: [{ id: 'w1', name: 'workspace', path: '/workspace' }],
      defaultMode: 'standard',
    },
    mounts: mountsState,
    meta: { file: '/tmp/does-not-exist/state.json', version: 'review' },
  }
}

let itemResponse = null
/** Tool rows served by `GET /mcp/tools`. */
let mcpToolRows = []
/** Mount tracker answers served by the overview and `GET /mounts`. */
let mountsState = { kb: { state: 'ready' } }
/** When true, `GET /mcp/tools` answers 500 (the tools service is unreadable). */
let toolsFailure = false
/** Text served by `POST /mcp/describe`. */
let describeText = ''

globalThis.fetch = async (url, init = {}) => {
  const method = (init.method || 'GET').toUpperCase()
  const target = String(url)
  calls.push({ method, target, body: init.body })
  let payload
  if (target.includes('/mcp/tools')) {
    if (toolsFailure) {
      return {
        ok: false,
        status: 500,
        json: async () => ({
          ok: false,
          error: { code: 'resource-pool/tools-unavailable', message: 'tool list unreadable' },
        }),
      }
    }
    payload = {
      ok: true,
      server: 'kb',
      description: '',
      disclosure: 'progressive',
      discover: { ok: true, reason: '' },
      tools: mcpToolRows,
    }
  } else if (target.includes('/mcp/tool')) {
    const body = JSON.parse(init.body || '{}')
    const member = boardState.mcp[body.server]
    const tools = { ...member.tools }
    if (body.clear === true) delete tools[body.tool]
    else tools[body.tool] = { enabled: body.enabled, modes: body.modes, workspaces: body.workspaces }
    boardState = {
      ...boardState,
      mcp: { ...boardState.mcp, [body.server]: { ...member, tools } },
    }
    payload = { ok: true, state: boardState }
  } else if (target.includes('/mcp/config')) {
    const body = JSON.parse(init.body || '{}')
    const member = boardState.mcp[body.server]
    const next = { ...member }
    if (body.description !== undefined) next.description = body.description
    if (body.disclosure !== undefined) next.disclosure = body.disclosure
    boardState = { ...boardState, mcp: { ...boardState.mcp, [body.server]: next } }
    payload = { ok: true, state: boardState }
  } else if (target.includes('/mcp/remove')) {
    const body = JSON.parse(init.body || '{}')
    const mcp = { ...boardState.mcp }
    delete mcp[body.server]
    boardState = { ...boardState, mcp }
    payload = { ok: true, state: boardState }
  } else if (target.includes('/mcp/update')) {
    const body = JSON.parse(init.body || '{}')
    const mcp = { ...boardState.mcp }
    const member = mcp[body.server]
    delete mcp[body.server]
    mcp[body.name] = member
    boardState = { ...boardState, mcp }
    updates.push(body)
    payload = {
      ok: true,
      state: boardState,
      mounts: mountsState,
      servers: [{ server: body.name, state: 'mounting' }],
    }
  } else if (target.includes('/mcp/describe')) {
    payload = { ok: true, description: describeText }
  } else if (target.includes('/proxy/test')) {
    const body = JSON.parse(init.body || '{}')
    const failed = String(body.proxyUrl).includes('unreachable')
    payload = {
      ok: true,
      result: {
        reachable: !failed,
        status: failed ? 0 : 200,
        ms: 12,
        error: failed ? '连接被拒绝' : '',
        proxy: body.proxyUrl,
      },
    }
  } else if (target.includes('/settings')) {
    const body = JSON.parse(init.body || '{}')
    boardState = {
      ...boardState,
      settings: { ...boardState.settings, ...(body.patch || {}) },
    }
    payload = { ok: true, state: boardState, autoUpdate: { nextRunAt: '' } }
  } else if (target.includes('/item')) {
    const body = JSON.parse(init.body || '{}')
    if (typeof itemResponse === 'function') payload = await itemResponse(body)
    else payload = { ok: true, state: boardState }
    if (payload && payload.ok && payload.state) boardState = payload.state
  } else if (target.includes('/resolve')) {
    payload = { ok: true, pool: { mode: 'standard', cwd: '/workspace', gated: true, gateSkills: true, gateMcp: false, skills: ['shared'], mcpServers: [] } }
  } else {
    payload = boardPayload()
  }
  return { ok: true, status: 200, json: async () => payload }
}

// ------------------------------------------------------------------- render

let tree = null

/** Drop every hook slot so a test can start from a fresh first render. */
function resetRuntime() {
  runtime.cursor = 0
  runtime.states = []
  runtime.refs = []
  runtime.callbacks = []
  runtime.effects = []
}

function render() {
  runtime.rendering = true
  runtime.cursor = 0
  try {
    tree = Panel()
  } finally {
    runtime.rendering = false
  }
}

function rerender() {
  scheduleRender()
}

test('the real Panel renders the persistent degradation banner and inherit interaction', async () => {
runtime.render = render
render()
await sleep(30)
rerender()
await sleep(30)

// The first GET must have populated the board: the skill row is now real.
const expand = findAll(tree, (node) => node.props && node.props['aria-label'] === 'Expand')[0]
assert.ok(expand, 'group caret rendered')
click(expand, 'expand group')
await sleep(30)
assert.ok(textOf(tree).includes('shared'), 'the synthetic skill row rendered')
assert.ok(textOf(tree).includes('kb'), 'the synthetic MCP row rendered')
assert.ok(textOf(tree).includes('1 tools'), 'the MCP tool count rendered')
assert.ok(textOf(tree).includes('(inherited)'), 'the inherited marker rendered on the condition chips')

// Expand the condition editor via the member Modes chip (the group header has
// its own chips; the member row's chips come later in the tree).
const memberChips = findAll(
  tree,
  (node) => node.props && node.props.role === 'button' && node.props.title === 'Conditions',
)
const modesChip = memberChips.find(
  (node) => textOf(node).trim().startsWith('Modes:') && textOf(node).includes('(inherited)'),
)
assert.ok(modesChip, 'member modes chip exists')
click(modesChip, 'member modes chip')
await sleep(20)

// The chip opens its own dimension only: one inherit control, not two.
assert.ok(textOf(tree).includes('inherit'), 'inherit control rendered')
let custom = byText(tree, 'custom')
assert.equal(custom.length, 1, 'only the modes dimension opened')
click(custom[0], 'modes custom')

await sleep(500) // 320ms debounce + flush

const itemCall = calls.find((call) => call.method === 'POST' && call.target.includes('/item'))
assert.ok(itemCall, 'autosave POST /item fired')
const body = JSON.parse(itemCall.body)
assert.equal(body.modesFrom, 'self')
assert.deepEqual(body.modes, ['standard'], 'panel sent the inherited value while switching to self')

// The server response carries a redacted activation warning; it must render as
// a persistent banner (not just a 3.2s toast).
itemResponse = async (requestBody) => ({
  ok: true,
  state: {
    ...boardState,
    skills: {
      ...boardState.skills,
      shared: { ...boardState.skills.shared, modes: requestBody.modes, modesFrom: requestBody.modesFrom },
    },
  },
  warning: { code: 'resource-pool/activation-degraded', message: 'Saved, but 1 session kept its old restriction.' },
})

const secondCustom = byText(tree, 'custom')[0]
assert.ok(secondCustom, 'custom toggle still present after save')
click(secondCustom, 'custom again')
await sleep(500)

const rendered = textOf(tree)
assert.ok(rendered.includes('Saved, but 1 session kept its old restriction.'), 'activation warning banner rendered')
assert.ok(rendered.includes('shared'), 'resource row still rendered next to the banner')

// A later successful GET (refresh) must not clear the warning.
const refresh = byText(tree, 'Refresh')[0]
assert.ok(refresh, 'refresh button rendered')
click(refresh, 'refresh')
await sleep(60)
assert.ok(textOf(tree).includes('Saved, but 1 session kept its old restriction.'), 'warning survived a successful refresh')

// Closing it clears the banner explicitly.
const close = byText(tree, 'Close')[0]
assert.ok(close, 'close button on banner rendered')
click(close, 'close')
await sleep(30)
assert.equal(textOf(tree).includes('Saved, but 1 session kept its old restriction.'), false, 'close dismissed the warning')

// Other tabs render their production bodies as well.
const sourcesTab = byText(tree, 'Sources')[0]
assert.ok(sourcesTab, 'Sources tab rendered')
click(sourcesTab, 'Sources tab')
await sleep(30)
assert.ok(textOf(tree).includes('example/project'), 'source row rendered')
assert.ok(textOf(tree).includes('Update'), 'source update control rendered')

const settingsTab = byText(tree, 'Settings')[0]
assert.ok(settingsTab, 'Settings tab rendered')
click(settingsTab, 'Settings tab')
await sleep(30)
assert.equal(textOf(tree).includes('Group switches'), false, 'the group-switch card is gone')
assert.ok(textOf(tree).includes('State file'), 'settings state file row rendered')

console.log(JSON.stringify({
  ok: true,
  itemBody: body,
  calls: calls.map((call) => `${call.method} ${call.target.split('?')[0]}`),
}, null, 2))
})

test('the MCP card saves an AI-generated description and inherits the member scope', async () => {
  resetRuntime()
  calls.length = 0
  itemResponse = null
  describeText = 'Generated purpose text.'
  mcpToolRows = [
    { name: 'mcp__kb__search', summary: 'Search the knowledge base.', registered: true, ambiguous: false },
  ]
  boardState = {
    version: 4,
    settings: { enabled: true, mcpGate: true, gateDefaultSkills: false },
    skills: {},
    sources: {},
    groups: {},
    mcp: {
      kb: {
        enabled: true,
        modes: ['standard'],
        workspaces: [],
        description: '',
        disclosure: 'progressive',
        tools: {},
        installedAt: '2026-11-18T00:00:00.000Z',
      },
    },
  }
  runtime.render = render
  render()
  await sleep(40)

  // Folded by default: the compact row renders, none of its sections do.
  const descriptionField = () =>
    findAll(tree, (node) => node.props && node.props['aria-label'] === 'Purpose description').length
  assert.equal(textOf(tree).includes('mcp__kb__search'), false, 'tools folded by default')
  assert.equal(descriptionField(), 0, 'injection section folded by default')

  // The 注入 chip opens the switch and the description, and nothing else.
  const injectChip = findAll(
    tree,
    (node) =>
      node.props &&
      node.props.role === 'button' &&
      node.props['aria-expanded'] === 'false' &&
      textOf(node).includes('Progressive injection'),
  )[0]
  assert.ok(injectChip, 'the injection chip is a disclosure trigger')
  click(injectChip, 'injection chip')
  await sleep(40)
  assert.equal(descriptionField(), 1, 'the injection section opened')
  assert.equal(textOf(tree).includes('mcp__kb__search'), false, 'the tools stay closed')

  // The tool list has its own trigger — the row caret — so opening injection did
  // not unfold it.
  const caret = findAll(
    tree,
    (node) => node.props && node.props.role === 'button' && node.props.title === 'Tools',
  )[0]
  assert.ok(caret, 'the row caret rendered')
  click(caret, 'row caret')
  await sleep(60)
  assert.ok(textOf(tree).includes('mcp__kb__search'), 'the tool row appears after expanding the caret')

  // A second disclosure level: the row summary stays folded until the name is
  // clicked, so a long catalog stays a list.
  assert.equal(textOf(tree).includes('Search the knowledge base.'), false, 'row summary folded')
  const toolName = findAll(
    tree,
    (node) => node.props && node.props.role === 'button' && textOf(node).trim() === 'mcp__kb__search',
  )[0]
  assert.ok(toolName, 'the tool name is a disclosure trigger')
  click(toolName, 'tool name')
  await sleep(40)
  assert.ok(textOf(tree).includes('Search the knowledge base.'), 'row summary opens on click')

  // An unconfigured tool follows the member scope and says so.
  assert.ok(textOf(tree).includes('Modes: Standard (from server)'), textOf(tree))

  // AI generation must reach the Host, not only the field: a description the
  // panel never queued used to vanish on the next board read.
  const aiButton = byText(tree, 'AI generate')[0]
  assert.ok(aiButton, 'AI generate rendered')
  click(aiButton, 'AI generate')
  await sleep(200)
  const configCall = calls.find((call) => call.method === 'POST' && call.target.includes('/mcp/config'))
  assert.ok(configCall, 'the generated description was saved')
  assert.equal(JSON.parse(configCall.body).description, describeText)
  assert.equal(boardState.mcp.kb.description, describeText, 'the Host kept the generated text')

  // Choosing "set separately" seeds the editor with the inherited value, so the
  // switch from inherit to explicit never drops the member scope.
  const modesChip = findAll(
    tree,
    (node) =>
      node.props &&
      node.props.role === 'button' &&
      textOf(node).trim().startsWith('Modes: Standard (from server)'),
  )[0]
  assert.ok(modesChip, 'the inherited modes chip rendered')
  click(modesChip, 'tool modes chip')
  await sleep(40)
  const custom = findAll(
    tree,
    (node) => node.props && typeof node.props.onClick === 'function' && textOf(node).trim() === 'custom',
  )[0]
  assert.ok(custom, 'the separate-setting control rendered')
  click(custom, 'tool modes custom')
  await sleep(500)
  const toolCall = calls.find((call) => call.method === 'POST' && call.target.includes('/mcp/tool'))
  assert.ok(toolCall, 'per-tool scope save fired')
  const toolBody = JSON.parse(toolCall.body)
  assert.equal(toolBody.tool, 'mcp__kb__search')
  assert.deepEqual(toolBody.modes, ['standard'], 'the inherited value was copied, not dropped')
})

// ------------------------------------------------- mount readiness / catalog

/** One MCP member with a connection definition and no saved tool config. */
function mcpOnlyBoard(definition) {
  boardState = {
    ...boardState,
    mcp: {
      kb: {
        enabled: true,
        modes: [],
        workspaces: [],
        description: '',
        disclosure: 'full',
        tools: {},
        ...(definition === undefined ? {} : { definition }),
        installedAt: '2026-11-18T00:00:00.000Z',
      },
    },
  }
}

/** First render plus the async board read it schedules. */
async function boot() {
  runtime.render = render
  render()
  await sleep(60)
  rerender()
  await sleep(60)
}

/**
 * Put the tracker back to "ready" and let the panel observe it.
 *
 * Tests that drive a mount to `mounting` leave the 1.6 s `/mounts` poller
 * running; settling it here keeps the file from hanging the event loop when an
 * assertion fails mid-test.
 */
async function settleMounts() {
  mountsState = { kb: { state: 'ready' } }
  refreshBoard()
  await sleep(60)
}

/** The row caret that unfolds the per-tool rows (same affordance as a group). */
function toolsCaret() {
  return findAll(
    tree,
    (node) => node.props && node.props.role === 'button' && node.props.title === 'Tools',
  )[0]
}

/** Click the toolbar 刷新 button. */
function refreshBoard() {
  const button = byText(tree, 'Refresh')[0]
  assert.ok(button, 'the toolbar refresh button rendered')
  click(button, 'refresh')
}

test('a tool list answered while the server is still mounting is refetched once it is ready', async () => {
  resetRuntime()
  calls.length = 0
  toolsFailure = false
  mcpToolRows = []
  mcpOnlyBoard(undefined)
  mountsState = { kb: { state: 'mounting' } }
  try {
    await boot()

    // The caret shows the real reason there are no tools: not mounted yet.
    click(toolsCaret(), 'row caret')
    await sleep(60)
    assert.equal(textOf(tree).includes('mcp__kb__search'), false, 'no tools while mounting')
    assert.ok(textOf(tree).includes('This server is not mounted yet'), textOf(tree))

    // The mount finishes. A toolbar refresh is all the panel gets - no reload.
    mountsState = { kb: { state: 'ready' } }
    mcpToolRows = [
      { name: 'mcp__kb__search', summary: 'Search the knowledge base.', registered: true, ambiguous: false },
    ]
    refreshBoard()
    await sleep(240)

    assert.ok(textOf(tree).includes('mcp__kb__search'), textOf(tree))
    // The badge and the list come from the same truth now.
    assert.ok(textOf(tree).includes('1 tools'), textOf(tree))
    assert.equal(textOf(tree).includes('This server is not mounted yet'), false)
  } finally {
    await settleMounts()
  }
})

test('a failed catalog read is not terminal: a readiness change refetches it', async () => {
  resetRuntime()
  calls.length = 0
  toolsFailure = true
  mcpToolRows = []
  mcpOnlyBoard(undefined)
  mountsState = { kb: { state: 'mounting' } }
  try {
    await boot()

    click(toolsCaret(), 'row caret')
    await sleep(80)
    assert.ok(textOf(tree).includes('Could not read the tool list'), textOf(tree))

    // The tools service comes back and the mount settles.
    toolsFailure = false
    mcpToolRows = [
      { name: 'mcp__kb__search', summary: 'Search the knowledge base.', registered: true, ambiguous: false },
    ]
    mountsState = { kb: { state: 'ready' } }
    refreshBoard()
    await sleep(240)

    assert.ok(textOf(tree).includes('mcp__kb__search'), textOf(tree))
    assert.equal(textOf(tree).includes('Could not read the tool list'), false)
  } finally {
    await settleMounts()
  }
})

test('the row menu opens the editor with the prefilled connection', async () => {
  resetRuntime()
  calls.length = 0
  toolsFailure = false
  mcpToolRows = []
  mountsState = { kb: { state: 'ready' } }
  mcpOnlyBoard({
    transport: 'streamable-http',
    url: 'https://example.com/mcp',
    headers: [{ name: 'Authorization', hasValue: true }],
  })
  await boot()

  // `. . .` opens the action bar; 编辑 opens the dialog.
  const menu = findAll(
    tree,
    (node) => node.props && node.props['aria-label'] === 'More actions',
  )[0]
  assert.ok(menu, 'the row menu trigger rendered')
  click(menu, 'menu')
  await sleep(60)
  const edit = byText(tree, 'Edit')[0]
  assert.ok(edit, 'the edit action rendered')
  click(edit, 'edit')
  await sleep(60)

  // The dialog is a component, so this harness sees the element rather than its
  // fields: assert the props the panel handed it, and let the pure builder test
  // (panel-state) cover the payload the form produces.
  const editor = findAll(
    tree,
    (node) => node.props && node.props.server === 'kb' && typeof node.props.onSave === 'function',
  )[0]
  assert.ok(editor, 'the editor dialog element rendered')
  assert.deepEqual(editor.props.definition, {
    transport: 'streamable-http',
    url: 'https://example.com/mcp',
    headers: [{ name: 'Authorization', hasValue: true }],
  })
  assert.deepEqual(editor.props.taken, [], 'no other member can collide')
})

test('the settings proxy card tests a draft and saves it through the API', async () => {
  resetRuntime()
  calls.length = 0
  itemResponse = null
  boardState = {
    version: 4,
    settings: { enabled: true, mcpGate: true, gateDefaultSkills: false, proxyUrl: '', proxyDomains: '' },
    skills: {},
    mcp: {},
    sources: {},
    groups: {},
  }
  runtime.render = render
  render()
  await sleep(30)

  const settingsTab = byText(tree, 'Settings')[0]
  assert.ok(settingsTab, 'settings tab rendered')
  click(settingsTab, 'settings tab')
  await sleep(30)
  const input = findAll(
    tree,
    (node) =>
      node.type === 'input' &&
      node.props &&
      String(node.props.placeholder || '').includes('socks5://'),
  )[0]
  assert.ok(input, 'proxy input rendered')
  const domains = findAll(
    tree,
    (node) =>
      node.type === 'textarea' &&
      node.props &&
      String(node.props.placeholder || '').includes('One per line'),
  )[0]
  assert.ok(domains, 'proxy domains textarea rendered')

  input.props.onChange({ target: { value: 'socks5://127.0.0.1:1080' } })
  domains.props.onChange({ target: { value: 'github.com\n*.github.com' } })
  await sleep(20)

  const testButton = byText(tree, 'Test connection')[0]
  assert.ok(testButton, 'test connection button rendered')
  click(testButton, 'test connection')
  await sleep(40)
  const testCall = calls.find((call) => call.target.includes('/proxy/test'))
  assert.ok(testCall, 'POST /proxy/test fired')
  assert.equal(JSON.parse(testCall.body).proxyUrl, 'socks5://127.0.0.1:1080')
  assert.ok(textOf(tree).includes('Connected (HTTP 200, 12 ms)'), 'probe result rendered')
  assert.ok(textOf(tree).includes('Download proxy'), 'proxy card rendered')

  const saveButton = byText(tree, 'Save proxy')[0]
  assert.ok(saveButton, 'save proxy button rendered')
  click(saveButton, 'save proxy')
  await sleep(40)
  const saveCall = calls.find((call) => call.method === 'POST' && call.target.endsWith('/settings'))
  assert.ok(saveCall, 'POST /settings fired')
  const savedPatch = JSON.parse(saveCall.body).patch
  assert.equal(savedPatch.proxyUrl, 'socks5://127.0.0.1:1080')
  assert.equal(savedPatch.proxyDomains, 'github.com\n*.github.com')
  assert.equal(boardState.settings.proxyUrl, 'socks5://127.0.0.1:1080')
  assert.equal(boardState.settings.proxyDomains, 'github.com\n*.github.com')
})
