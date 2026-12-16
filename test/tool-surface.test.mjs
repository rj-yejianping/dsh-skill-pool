/**
 * The pool must read the global tool surface through whatever API the running
 * DSH offers: current releases expose `getAll()` and have no `schemas()`, and a
 * probe that reads a missing method reported every MCP mount as "never showed
 * up" while its tools were registered and working.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { canReadToolSurface, readToolSurface, toolSurface } from '../src/tool-surface.js'

test('a host with only getAll() still yields the surface', () => {
  const tools = { getAll: () => [{ name: 'mcp__alpha__find' }, { name: 'other' }, { notName: true }] }
  assert.equal(canReadToolSurface(tools), true)
  assert.deepEqual(toolSurface(tools).map((entry) => entry.name), ['mcp__alpha__find', 'other'])
})

test('a host with only schemas() keeps the older path', () => {
  const tools = { schemas: () => [{ name: 'mcp__beta__read' }] }
  assert.equal(canReadToolSurface(tools), true)
  assert.deepEqual(toolSurface(tools).map((entry) => entry.name), ['mcp__beta__read'])
})

test('schemas() wins when a host offers both', () => {
  const tools = {
    schemas: () => [{ name: 'from-schemas' }],
    getAll: () => [{ name: 'from-getAll' }],
  }
  assert.deepEqual(toolSurface(tools).map((entry) => entry.name), ['from-schemas'])
})

test('an unreadable surface is null, not an empty list', () => {
  assert.equal(toolSurface(undefined), null)
  assert.equal(toolSurface({}), null)
  assert.equal(toolSurface({ schemas: () => { throw new Error('unavailable') } }), null)
  assert.equal(toolSurface({ getAll: () => 'not an array' }), null)
  assert.equal(canReadToolSurface({}), false)
  // The throwing variant keeps the cause for callers that must fail closed.
  assert.throws(() => readToolSurface({ schemas: () => { throw new Error('boom') } }), /boom/)
})
