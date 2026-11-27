/**
 * Mount primitives shared by the panel API and boot-time re-mounting.
 *
 * One MCP mount is: replace the managed `mcp-client` Loader row (remove, then
 * create), then wait until that server's public `mcp__<server>__*` tools are
 * registered. The wait is what makes "ready" mean "usable" — a row alone proves
 * nothing, an unreachable server creates a row and never connects.
 *
 * @module dsh-skill-pool/mount
 */

import { isAmbiguousMcpToolName, mcpServerOf } from './rules.js'
import { removeMcpServer, upsertMcpServer } from './uploads.js'

/** Default readiness window for one MCP mount (§6: 20s). */
export const DEFAULT_PROBE_TIMEOUT_MS = 20_000

/** Default readiness polling interval. */
export const DEFAULT_PROBE_INTERVAL_MS = 500

/**
 * Default window for the replaced row's tools to disappear.
 *
 * A re-mount of an existing server must not be judged by the previous
 * connection's tools: the row is removed first, and that row's tools unregister
 * asynchronously. 2s covers a local plugin teardown; a slower Host simply takes
 * the old tools' word only until the window ends (the readiness probe still
 * needs the server's tools to be present *after* this point).
 */
export const DEFAULT_SETTLE_MS = 2_000

/**
 * Whether at least one of the server's public tools is registered right now.
 * @param {object} ctx - plugin context.
 * @param {string} serverName - pool server name.
 * @returns {boolean} true when the server exposed at least one tool.
 */
export function hasServerTools(ctx, serverName) {
  const tools = ctx.get('tools')
  if (tools === undefined || typeof tools.schemas !== 'function') return false
  try {
    return tools.schemas().some((schema) => {
      const name = schema?.name
      if (typeof name !== 'string' || !name.startsWith('mcp__')) return false
      // A name that cannot be attributed to exactly one server must not make
      // another server look ready (e.g. `mcp__a___b` from server `a_`).
      return !isAmbiguousMcpToolName(name) && mcpServerOf(name) === serverName
    })
  } catch {
    return false
  }
}

/**
 * Mount one server in the background, tracking progress for the panel.
 *
 * The row is created/updated synchronously-ish (awaited inside the tracked
 * run); readiness is polled until the window expires. Failure is reported, not
 * thrown, so one dead server never blocks another.
 *
 * @param {object} options - mount options.
 * @param {object} options.ctx - plugin context.
 * @param {string} options.serverName - pool server name.
 * @param {object} options.definition - stored connection definition.
 * @param {{start: Function}} options.mounts - mount tracker.
 * @param {number} [options.timeoutMs] - readiness window.
 * @param {number} [options.intervalMs] - polling interval.
 * @param {{info?: Function, warn?: Function}} [options.logger] - logger.
 * @param {string} [options.origin] - `import` | `boot` | `edit`, for the log line.
 * @param {number} [options.settleMs] - window for a replaced row's tools to vanish.
 * @returns {void}
 */
export function mountServer({
  ctx,
  serverName,
  definition,
  mounts,
  timeoutMs,
  intervalMs,
  logger,
  origin = 'import',
  settleMs,
}) {
  const waitMs = Number.isFinite(timeoutMs) ? timeoutMs : DEFAULT_PROBE_TIMEOUT_MS
  const everyMs = Number.isFinite(intervalMs) ? intervalMs : DEFAULT_PROBE_INTERVAL_MS
  const settleWait = Number.isFinite(settleMs) ? Math.max(0, settleMs) : DEFAULT_SETTLE_MS
  mounts.start(serverName, async () => {
    // Replacing an existing row is not the same as reconnecting it: the old
    // plugin instance keeps its tools registered, so a probe that starts right
    // away sees the OLD connection's tools and reports "ready" for a definition
    // that never connected. Dropping the row first — the same thing 删除 +
    // 重新导入 does by hand — and waiting for its tools to go away is what makes
    // this answer for the new definition.
    let replaced = false
    try {
      await removeMcpServer(ctx, serverName)
      replaced = true
    } catch {
      // Nothing of ours to remove: a fresh import, or a row this pool does not
      // own. Either way the create below defines the connection.
      replaced = false
    }
    if (replaced && settleWait > 0) {
      const goneBy = Date.now() + settleWait
      while (Date.now() < goneBy && hasServerTools(ctx, serverName)) {
        await new Promise((resolve) => setTimeout(resolve, everyMs))
      }
    }
    await upsertMcpServer(ctx, serverName, definition)
    const deadline = Date.now() + waitMs
    while (Date.now() < deadline) {
      if (hasServerTools(ctx, serverName)) {
        logger?.info?.(`[skill-pool] MCP server ready (${origin}): ${serverName}`)
        return
      }
      await new Promise((resolve) => setTimeout(resolve, everyMs))
    }
    throw new Error(
      `已创建连接，但 ${Math.round(waitMs / 1000)}s 内没有观察到该 Server 的工具：请检查 URL/命令、鉴权与服务是否可达`,
    )
  })
}
