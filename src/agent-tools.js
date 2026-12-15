/**
 * An Agent-scoped tool registry for the discover entries.
 *
 * DSH 0.3 registers a tool for a scope, not for a step: `ctx.tools.register()`
 * takes one argument, so a step-time `{ when }` predicate is not part of the
 * installed contract (the second argument is silently ignored). The supported
 * way to keep a schema out of an Agent's step snapshot is to include a registry
 * whose `get`/`getAll` answer per Agent, exactly like `@deepseek-ai/dsh-tools`'s
 * `AgentToolRegistry`. This mirrors that contract without importing a
 * `@deepseek-ai/*` module, so the package keeps working against any host that
 * ships `ctx.tools.include()`.
 *
 * @module dsh-skill-pool/agent-tools
 */

/**
 * Create an Agent-scoped registry.
 *
 * @returns {{
 *   register(tool: { name: string }): () => void,
 *   get(name: string, agent?: object): { name: string } | undefined,
 *   getAll(agent?: object): Array<{ name: string }>,
 *   set(agent: object, names: string[]): void,
 *   forget(agent: object): void,
 * }} registry.
 */
export function createAgentToolRegistry() {
  /** @type {Map<string, { name: string }>} */
  const entries = new Map()
  /** @type {WeakMap<object, Set<string>>} */
  const added = new WeakMap()

  return {
    /**
     * @param {{ name: string }} tool registered definition.
     * @returns {() => void} disposer that removes exactly this definition.
     */
    register(tool) {
      if (tool === null || typeof tool !== 'object' || typeof tool.name !== 'string' || tool.name === '') {
        throw new TypeError('a discover entry needs a non-empty string name')
      }
      entries.set(tool.name, tool)
      return () => {
        if (entries.get(tool.name) === tool) entries.delete(tool.name)
      }
    },

    /**
     * @param {string} name tool name.
     * @param {object} [agent] viewing Agent; omitted reads every registration.
     * @returns {{ name: string } | undefined} the definition this Agent sees.
     */
    get(name, agent) {
      if (agent !== undefined && added.get(agent)?.has(name) !== true) return undefined
      return entries.get(name)
    },

    /**
     * @param {object} [agent] viewing Agent; omitted lists every registration.
     * @returns {Array<{ name: string }>} entries this Agent sees.
     */
    getAll(agent) {
      const all = [...entries.values()]
      if (agent === undefined) return all
      const names = added.get(agent)
      return names === undefined ? [] : all.filter((tool) => names.has(tool.name))
    },

    /**
     * Replace the discover entries one Agent sees.
     *
     * @param {object} agent exact Agent whose set changes.
     * @param {string[]} names registered entry names to show; empty hides all.
     * @returns {void}
     * @throws {Error} when a name is not registered here.
     */
    set(agent, names) {
      const known = new Set(entries.keys())
      const unknown = names.filter((name) => !known.has(name))
      if (unknown.length > 0) {
        throw new Error(
          `cannot show unregistered discover entr${unknown.length > 1 ? 'ies' : 'y'} ${unknown
            .map((name) => `"${name}"`)
            .join(', ')} to an Agent`,
        )
      }
      added.set(agent, new Set(names))
    },

    /**
     * Drop one Agent's set (Agent disposal). The Agent object stays a key in
     * the WeakMap until it is collected, which is harmless.
     * @param {object} agent Agent to forget.
     * @returns {void}
     */
    forget(agent) {
      if (agent !== null && typeof agent === 'object') added.delete(agent)
    },
  }
}
