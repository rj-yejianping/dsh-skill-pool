import assert from 'node:assert/strict'
import test from 'node:test'

import { hasServerTools, mountServer } from '../src/mount.js'

function ctxWith(schemas) {
  return { get: (name) => (name === 'tools' ? { schemas: () => schemas } : undefined) }
}

test('mount readiness ignores ambiguous public names that merely share a prefix', () => {
  assert.equal(hasServerTools(ctxWith([{ name: 'mcp__a___b' }]), 'a'), false)
  assert.equal(hasServerTools(ctxWith([{ name: 'mcp__alpha__report_0123456789ab' }]), 'alpha'), false)
  assert.equal(hasServerTools(ctxWith([{ name: 'mcp__a__search' }]), 'a'), true)
  assert.equal(hasServerTools(ctxWith([{ name: 'mcp__alpha__a__x' }]), 'alpha'), false)
})

/** A fake Loader that records what a mount did to it, in order. */
function loaderSpy() {
  const calls = []
  const rows = new Map()
  return {
    calls,
    rows,
    loader: {
      create: async (entry) => {
        calls.push({ op: 'create', id: entry.id, config: entry.config, name: entry.name })
        rows.set(entry.id, entry)
      },
      update: async (id, entry) => {
        calls.push({ op: 'update', id, config: entry.config, name: entry.name })
        rows.set(id, { id, ...entry })
      },
      remove: async (id) => {
        calls.push({ op: 'remove', id })
        rows.delete(id)
      },
      resolve: (id) => {
        if (!rows.has(id)) throw new Error('not found')
        return rows.get(id)
      },
    },
  }
}

test('a re-mount replaces the row and waits for the old tools to disappear', async () => {
  const spy = loaderSpy()
  const serverName = 'alpha'
  // The row already exists and its old tools are registered: exactly the state
  // an edit starts from.
  spy.rows.set('rp-alpha', { id: 'rp-alpha', name: '@deepseek-ai/dsh-mcp-client', config: { url: 'http://old' } })
  let schemas = [{ name: 'mcp__alpha__old' }]
  const ctx = {
    get: (name) => {
      if (name === 'loader') return spy.loader
      if (name === 'tools') return { schemas: () => schemas }
      return undefined
    },
  }
  const mounts = { start: (name, run) => { runs.push(run) } }
  const runs = []
  mountServer({
    ctx,
    serverName,
    definition: { transport: 'streamable-http', url: 'http://new' },
    mounts,
    timeoutMs: 400,
    intervalMs: 20,
    settleMs: 200,
  })
  assert.equal(runs.length, 1, 'mount runs in the background tracker')

  // The old tools vanish only once the row is gone; the new connection then
  // registers its own. Without the settle step the probe would have accepted the
  // old tools and called the new definition "ready".
  const pending = runs[0]()
  await new Promise((resolve) => setTimeout(resolve, 40))
  schemas = []
  await new Promise((resolve) => setTimeout(resolve, 40))
  schemas = [{ name: 'mcp__alpha__new' }]
  await pending

  assert.deepEqual(spy.calls.map((call) => call.op), ['remove', 'create'])
  assert.equal(spy.calls[1].config.url, 'http://new')
  assert.equal(spy.calls[1].name, '@deepseek-ai/dsh-mcp-client', 'the created row keeps its plugin name')
})

test('a fresh mount never calls remove on a row the pool does not own', async () => {
  const spy = loaderSpy()
  let schemas = []
  const ctx = {
    get: (name) => {
      if (name === 'loader') return spy.loader
      if (name === 'tools') return { schemas: () => schemas }
      return undefined
    },
  }
  const runs = []
  mountServer({
    ctx,
    serverName: 'fresh',
    definition: { transport: 'stdio', command: 'node' },
    mounts: { start: (_name, run) => { runs.push(run) } },
    timeoutMs: 200,
    intervalMs: 20,
    settleMs: 100,
  })
  const pending = runs[0]()
  await new Promise((resolve) => setTimeout(resolve, 30))
  schemas = [{ name: 'mcp__fresh__run' }]
  await pending
  assert.deepEqual(spy.calls.map((call) => call.op), ['create'])
})
