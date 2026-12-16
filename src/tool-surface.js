/**
 * Read the global tool surface through whichever API the running DSH offers.
 *
 * The pool only needs names, and DSH renamed the way a plugin asks for them:
 * newer releases expose the definitions through `tools.getAll()`, older ones
 * through `tools.schemas()`. Going through one helper keeps the gate, the
 * inventory and the MCP mount probe on the same answer — a probe that reads a
 * method the host no longer has would report every MCP mount as "never showed
 * up" even while its tools are registered and working.
 *
 * @module dsh-skill-pool/tool-surface
 */

/**
 * Whether one value looks like a tool descriptor with a usable name.
 * @param {unknown} entry candidate.
 * @returns {boolean} true when `entry.name` is a string.
 */
function named(entry) {
  return typeof entry?.name === 'string'
}

/**
 * List the tools the global surface currently exposes.
 *
 * @param {object | undefined} tools the `tools` service, or undefined.
 * @returns {Array<{ name: string }> | null} descriptors, or null when the
 *   surface cannot be read for any reason (a caller must not read "null" as
 *   "no tools": the two mean different things to a gate).
 */
export function readToolSurface(tools) {
  if (tools === undefined || tools === null) return null
  // `schemas()` is the older global-surface API and the only one that answers
  // with schemas rather than definitions; hosts that still offer it keep their
  // existing behaviour. `getAll()` is what current releases expose instead.
  if (typeof tools.schemas === 'function') {
    const listed = tools.schemas()
    return Array.isArray(listed) ? listed.filter(named) : null
  }
  if (typeof tools.getAll === 'function') {
    const listed = tools.getAll()
    return Array.isArray(listed) ? listed.filter(named) : null
  }
  return null
}

export function toolSurface(tools) {
  try {
    return readToolSurface(tools)
  } catch {
    return null
  }
}

/**
 * Whether the running host exposes the tool surface at all.
 *
 * @param {object | undefined} tools the `tools` service, or undefined.
 * @returns {boolean} true when either listing API exists.
 */
export function canReadToolSurface(tools) {
  return typeof tools?.getAll === 'function' || typeof tools?.schemas === 'function'
}
