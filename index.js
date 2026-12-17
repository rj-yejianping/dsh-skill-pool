/**
 * Resource pool for DeepSeek Harness (single global pool).
 *
 * One Host plugin owns:
 * - a durable document (`$DSH_HOME/resource-pool/state.json`) holding the pool
 *   members (skills / MCP servers with per-item mode+workspace scopes) and the
 *   skill-library sources;
 * - the per-Agent gate that applies the pool to a live session by restricting
 *   tools, replacing the native `skill` loader with a filtered one, and stating
 *   the active pool in the system prompt;
 * - the HTTP surface the settings page calls, plus a `resource_pool_status`
 *   tool so an Agent can explain why a resource is missing.
 *
 * The settings page is the browser half (`./client`); no sidebar entry.
 *
 * @module dsh-skill-pool
 */

import { createRequire } from 'node:module'

import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'

import { StateReadError, StateStore, defaultState, statePath } from './src/store.js'
import { registerWebApi } from './src/web-api.js'
import { createActivation, modeOf, workspaceOf } from './src/activation.js'
import { createMcpDisclosure } from './src/disclosure.js'
import { createMountTracker } from './src/uploads.js'
import { remountPoolServers } from './src/remount.js'
import { resolvePool } from './src/rules.js'
import { configureLibrary } from './src/library.js'
import { createAutoUpdater } from './src/auto-update.js'

/** Loader plugin name. */
export const name = 'skill-pool'

/** Required services; everything else is discovered through `ctx.get`. */
export const inject = ['tools']

/**
 * Package version reported to the panel.
 *
 * Read from package.json instead of a literal: a duplicated version string is
 * exactly how the panel ended up claiming 0.3.0 while 0.3.1 was installed. Node
 * resolves `./package.json` because it is in this package's `exports`.
 */
const VERSION = (() => {
  try {
    return createRequire(import.meta.url)('./package.json').version
  } catch {
    return 'unknown'
  }
})()

/** Schemastery schema surfaced by `Config.listConfigs` and the profile patch. */
export const Config = z.object({
  file: z.string().default('').description('Absolute state file path; empty uses $DSH_HOME/resource-pool/state.json.'),
  enabled: z.boolean().default(true).description('Master switch; false keeps the panel but never gates a session.'),
  gitTimeoutMs: z.number().default(600_000).description('Timeout for one download: sparse clone, full clone, tarball fetch and tar unpack (ms). Raise it on a throttled link; the whole chain is per source.'),
  checkTimeoutMs: z.number().default(30_000).description('Timeout for one small check request: git ls-remote, commits API, GitLab tree listing (ms). Kept short so a dead link fails fast instead of stalling a check-all.'),
  proxy: z.string().default('').description('Fallback proxy URL for GitHub/GitLab downloads when the Settings panel field is empty, e.g. http://user:pass@host:port or socks5://host:port. Injected into git subprocesses and used for HTTP archive/API downloads. Empty means direct.'),
  mirrorPrefix: z.string().default('').description('URL prefix prepended to GitHub clone and archive URLs, ghproxy style (e.g. https://mirror.example/). Empty means no mirror.'),
})

/**
 * Mount the plugin.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {{ file?: string, enabled?: boolean, gitTimeoutMs?: number, checkTimeoutMs?: number, proxy?: string, mirrorPrefix?: string }} [config] - validated configuration.
 */
export function apply(ctx, config = {}) {
  const logger = ctx.logger ?? undefined
  const file = typeof config.file === 'string' && config.file.trim().length > 0 ? config.file.trim() : statePath()
  const store = new StateStore({ file, logger, version: VERSION })
  const masterEnabled = config.enabled !== false
  // A profile-level proxy remains the fallback when the panel setting is empty;
  // the panel's own value is synchronised by the web API whenever state is read
  // or saved.
  const fallbackProxy = typeof config.proxy === 'string' ? config.proxy : ''
  // Download policy lives in the library module so the routes do not have to
  // thread a settings object through every signature. Applied before any route
  // can run.
  configureLibrary({
    downloadTimeoutMs: config.gitTimeoutMs,
    checkTimeoutMs: config.checkTimeoutMs,
    proxy: fallbackProxy,
    mirrorPrefix: config.mirrorPrefix,
    logger,
  })

  /** Read the stored document with fail-closed validation (diagnostics too). */
  const readStoredState = () => store.read({ fresh: true })

  /** Effective document: the profile's master switch wins over the stored one. */
  const getState = async () => {
    if (!masterEnabled) {
      // A deliberately disabled plugin never gates a session, so a corrupt file
      // must not turn into a creation failure. Keep the panel/status diagnostic
      // path (which reads the store directly) intact and fall back to an empty,
      // ungated document. Nothing is written.
      try {
        const state = await readStoredState()
        return { ...state, settings: { ...state.settings, enabled: false } }
      } catch (error) {
        // Only a state-reader failure is expected here; anything else is a bug
        // and must not be turned into a silent "ungated" answer.
        if (!(error instanceof StateReadError)) throw error
        logger?.warn?.(`[skill-pool] plugin disabled; ignoring unreadable state: ${error.message}`)
        const state = defaultState()
        return { ...state, settings: { ...state.settings, enabled: false } }
      }
    }
    return readStoredState()
  }

  const activation = createActivation({ ctx, getState, logger })

  const meta = { version: VERSION, file, pluginName: 'dsh-skill-pool' }

  // The one always-resident `<server>_discover` entry per progressive service.
  // It reads the per-Agent record and expands through the same activation layer
  // the pool already owns, so a discover call can never grant more than the pool
  // would have. `enabled` is the activation layer's guard fact: without the
  // global guard there is no backstop to a hidden schema, so progressive is off
  // and no discover entry may be offered. Created before the Agent listeners
  // because they refresh the per-Agent entry sets after every activation pass.
  const disclosure = createMcpDisclosure({
    ctx,
    logger,
    getState,
    recordOf: activation.recordOf,
    expandService: activation.expandService,
    modeOf: (agent) => modeOf(ctx, agent),
    workspaceOf: (agent) => workspaceOf(agent),
    enabled: () => activation.progressiveAvailable,
    defineTool,
  })

  // Apply to existing Agents too: a plugin reload must not leave live sessions
  // ungated until they are recreated.
  ctx.inject(['agents'], () => {
    void activation
      .reapplyAll()
      .then(() => disclosure.refresh())
      .catch((error) => {
        logger?.warn?.(`[skill-pool] re-apply of live Agents failed: ${error instanceof Error ? error.message : String(error)}`)
      })
  })

  ctx.on('agent/created', async ({ agent }) => {
    // Listeners are awaited before creation resolves and before the Agent may
    // assemble its first request. If the state file cannot be read safely and
    // this Agent has no previous gate, `applyToAgent` rejects: letting creation
    // continue would publish an Agent with no MCP restriction (fail-open).
    await activation.applyToAgent(agent)
    // The discover entries this Agent may see follow from the record that pass
    // just built: exactly the services that are activated, gated and still
    // progressive for this Agent. Nothing is visible before this attach.
    disclosure.attach(agent)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    disclosure.forget(agent)
    activation.disposeAgent(agent)
  })

  // A preset switch changes which modes are in effect without touching the pool
  // document, so the session header alone would keep the old mode forever.
  // `agent-preset/selected` is emitted with (sessionId, presetId) after the Agent
  // has been rebound, which is exactly when the gate has to be recomputed.
  ctx.on('agent-preset/selected', (sessionId) => {
    const registry = ctx.get('agents')
    const live = typeof registry?.list === 'function' ? registry.list() : []
    const agent = live.find((candidate) => candidate?.session?.id === sessionId || candidate?.id === sessionId)
    if (agent === undefined) return
    void activation
      .applyToAgent(agent, { force: true, conservative: true })
      .then(() => disclosure.attach(agent))
      .catch((error) => {
        logger?.warn?.(`[skill-pool] preset re-apply failed: ${error instanceof Error ? error.message : String(error)}`)
      })
  })

  /**
   * Reconcile the global discover registrations with the stored document.
   *
   * Never rejects: a panel save must still succeed (and report the re-apply
   * result) when the document cannot be read for this extra sync, and a failed
   * startup sync must not break the mount. `disclosure.sync` itself reports
   * per-service problems; only the read can throw here.
   */
  const resyncDisclosure = async () => {
    try {
      disclosure.sync(await getState())
    } catch (error) {
      logger?.warn?.(
        `[skill-pool] discover registry sync failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  // Registrations live on each Agent's context and the discover entries on the
  // plugin's; release both when the plugin unloads instead of waiting for Agent
  // disposal. The global guard is released by its own effect on the same fiber.
  ctx.effect(() => () => {
    disclosure.dispose()
    activation.disposeAll()
  }, 'resource-pool.lifecycle')

  // A panel or a hand-edited document may already select progressive injection;
  // publish those entries before the first Agent assembles a request.
  void resyncDisclosure().catch((error) => {
    // `resyncDisclosure` is already failure-contained; this is the log-only
    // backstop for the log call itself, so the startup path can never surface an
    // unhandled rejection.
    try {
      logger?.warn?.(
        `[skill-pool] discover registry sync rejected: ${error instanceof Error ? error.message : String(error)}`,
      )
    } catch {
      /* a logger failure must not break the mount */
    }
  })

  const mounts = createMountTracker()

  // Declared before the routes so a settings save can replan the schedule; the
  // updater itself is created right after them (it needs the route core).
  let autoUpdater = null

  const webApi = registerWebApi({
    ctx,
    store,
    mounts,
    meta,
    logger,
    fallbackProxy,
    // Per-server discover registration status: the panel must be able to say
    // "发现入口不可用：名称冲突" instead of offering a switch that cannot work.
    discoverStatus: (server) => disclosure.statusOf(server),
    discoverPreflight: (server) => disclosure.preflightOf(server),
    // The panel's counts describe the activation result, so the discover registry
    // is reconciled only after every live Agent was re-applied, with the document
    // that re-apply just used (the panel's own request already committed it).
    onChanged: async () => {
      const result = await activation.reapplyAll()
      await resyncDisclosure()
      // A settings save may have changed the automatic-update schedule.
      autoUpdater?.refresh()
      return result
    },
  })

  // The pool's own traffic uses the same check/update-all core the panel calls,
  // so a scheduled pull cannot diverge from a manual one. The schedule is off by
  // default and a disabled pool never runs it.
  autoUpdater = createAutoUpdater({
    getSettings: async () => {
      const state = await getState()
      if (!masterEnabled || state.settings.enabled === false) {
        return { ...state.settings, autoUpdateMode: 'off' }
      }
      return state.settings
    },
    run: (mode) => webApi.autoUpdate.run(mode),
    logger,
  })
  ctx.effect(() => {
    autoUpdater.start()
    return () => autoUpdater.stop()
  }, 'resource-pool.auto-update')

  // Storage keeps each MCP member's connection definition precisely so this
  // activation can restore it: a Host restart drops every Loader row, and
  // without this the pool would come back listing servers with zero tools.
  // Waiting for `loader` means the rows are created as soon as the service that
  // owns them exists, and the remount itself stays in the background.
  let remounted = false
  ctx.inject(['loader'], () => {
    if (remounted) return
    remounted = true
    void remountPoolServers({ ctx, getState, mounts, logger }).catch((error) => {
      logger?.warn?.(`[skill-pool] remount failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  })

  // Read-only self-report: answers "why is this skill/MCP tool missing?" for the
  // calling Agent and doubles as the plugin's own health probe.
  const statusTool = defineTool({
    name: 'resource_pool_status',
    description:
      'Report the resource pool state for the current session: resolved Agent mode/workspace, which skills and MCP servers the pool activates here, and the pool size. Use it when a skill or MCP tool you expected is missing.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: true, properties: {} },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(_args, exec) {
      let state
      try {
        const stored = await readStoredState()
        state = masterEnabled ? stored : { ...stored, settings: { ...stored.settings, enabled: false } }
      } catch (error) {
        // A status call must stay answerable precisely when the pool is
        // degraded, so the Agent can explain why resources are unavailable.
        const expected = error instanceof StateReadError
        const code = expected ? error.code : 'resource-pool/state-unavailable'
        const message = expected ? error.message : 'resource-pool state is unavailable'
        return {
          plugin: 'dsh-skill-pool',
          version: VERSION,
          stateFile: file,
          masterEnabled,
          stateStatus: {
            ok: false,
            code,
            message,
            recovery:
              'No pool was applied from the unreadable document. Existing Agents keep their previous gate; new Agents are refused. Back up state.json, repair or restore it, then retry.',
          },
          pool: null,
        }
      }
      const agent = exec?.agent
      const mode = agent === undefined ? '' : modeOf(ctx, agent)
      const cwd = agent === undefined ? '' : workspaceOf(agent)
      const pool = resolvePool(state, { mode, cwd })
      return {
        plugin: 'dsh-skill-pool',
        version: VERSION,
        stateFile: file,
        masterEnabled,
        stateStatus: { ok: true },
        mode,
        cwd,
        ...pool,
        counts: { skills: Object.keys(state.skills).length, mcp: Object.keys(state.mcp).length, sources: Object.keys(state.sources).length },
        settings: state.settings,
      }
    },
  })

  ctx.effect(() => ctx.tools.register(statusTool), 'resource-pool.status-tool')
}
