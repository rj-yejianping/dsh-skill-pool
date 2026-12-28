import assert from 'node:assert/strict'
import test from 'node:test'

import { collectMcpServers, collectModes, collectModesAsync, collectWorkspaces } from '../src/inventory.js'

/** Minimal plugin context stub for the mode collectors. */
function context() {
  const services = {
    agents: {
      list: () => [{ session: { header: { agentPreset: 'cordis' } } }],
    },
    agentPresets: {
      defaultId: 'standard',
      list: async () => [
        { id: 'standard', name: 'Standard', order: 1 },
        { id: 'cordis', name: 'Cordis', order: 2 },
      ],
    },
  }
  return { get: (name) => services[name] }
}

test('collectModes no longer offers the synthetic default mode', () => {
  const ids = collectModes(context()).map((mode) => mode.id)
  assert.deepEqual(ids, ['cordis'])
  assert.equal(ids.includes('default'), false)
})

test('collectModesAsync lists real presets by order and never default', async () => {
  const ids = (await collectModesAsync(context())).map((mode) => mode.id)
  assert.deepEqual(ids, ['standard', 'cordis'])
})

test('a session whose preset is unknown is still listed once', async () => {
  const services = {
    agents: { list: () => [{ session: { header: { agentPreset: 'custom' } } }] },
    agentPresets: { list: async () => [{ id: 'standard', name: 'Standard', order: 1 }] },
  }
  const ids = (await collectModesAsync({ get: (name) => services[name] })).map((mode) => mode.id)
  assert.deepEqual(ids, ['standard', 'custom'])
})

test('collectMcpServers does not attribute an ambiguous public name to a server prefix', () => {
  const ctx = {
    get: (name) => (name === 'tools' ? { schemas: () => [{ name: 'mcp__alpha__search' }, { name: 'mcp__alpha__a__x' }, { name: 'mcp__alpha___b' }] } : undefined),
  }
  const rows = collectMcpServers(ctx)
  const alpha = rows.find((row) => row.serverName === 'alpha')
  assert.deepEqual(alpha.tools, ['mcp__alpha__search'])
  assert.equal(alpha.toolCount, 1)
})

test('collectWorkspaces keeps the legacy Workspace.path shape', () => {
  const ctx = {
    get: (name) => (name === 'workspaceRegistry' ? {
      list: () => [{ id: 'ws-1', title: 'Legacy', path: '/workspace/legacy' }],
    } : undefined),
  }
  assert.deepEqual(collectWorkspaces(ctx), [{ id: 'ws-1', name: 'Legacy', path: '/workspace/legacy' }])
})

test('collectWorkspaces resolves DSH 0.4 workspaces through their default environment', () => {
  const registry = {
    list: () => [{ id: 'ws-2', title: 'Modern', defaultEnvironmentId: 'env-2' }],
    environments: {
      mainDirectory: (id) => {
        assert.equal(id, 'env-2')
        return '/workspace/modern'
      },
    },
  }
  const ctx = {
    get: (name) => (name === 'workspaceRegistry' ? registry : undefined),
  }
  assert.deepEqual(collectWorkspaces(ctx), [{ id: 'ws-2', name: 'Modern', path: '/workspace/modern' }])
})

test('collectWorkspaces skips a 0.4 workspace whose environment cannot be resolved', () => {
  const registry = {
    list: () => [{ id: 'ws-3', title: 'Broken', defaultEnvironmentId: 'env-missing' }],
    environments: {
      mainDirectory: () => { throw new Error('unknown environment') },
    },
  }
  const ctx = {
    get: (name) => (name === 'workspaceRegistry' ? registry : undefined),
  }
  assert.deepEqual(collectWorkspaces(ctx), [])
})
