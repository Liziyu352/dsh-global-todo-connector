/**
 * Plugin entry point.
 *
 * Three contracts shape this file:
 *
 *   1. `dsh-global-todo` must be present, or nothing here makes sense.  It
 *      exposes no Cordis service, so there is no `inject` to wait on — the
 *      dependency is a *data* dependency on its JSON store.  We therefore check
 *      both the live loader entries and the store file, and bail out quietly
 *      (one log line) when neither says the plugin is installed.
 *   2. Every registration belongs to this context and must be disposable. The
 *      Loader may unload or reload this plugin at any moment, and a leaked
 *      timer, tool or route would outlive it.
 *   3. `Config` is a **live binding** filled inside `apply()`. The settings
 *      service reads `entry.fiber.runtime.Config` only after `apply` has run,
 *      so a module-level schema would be frozen before the profile is known —
 *      and a bare `import '@deepseek-ai/schemastery'` cannot resolve at all
 *      from a link-installed checkout.
 *
 * The plugin deliberately imports nothing from `@deepseek-ai/*`: tools use raw
 * JSON Schema and routes use the plain `webServer.register` contract, which is
 * what keeps this working across 0.2.x releases and in lean compositions that
 * do not load the agent preset. The schema builder is loaded through
 * `createRequire` at runtime for the same reason.
 */

import { access } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'

import { createManager } from './manager.js'
import { createRoutes } from './routes.js'
import { createTools } from './tools.js'
import { resolveStorePath } from './store.js'
import { buildConfigSchema } from './schema.js'
import { DEFAULTS } from './defaults.js'

export const name = 'dsh-global-todo-connector'
export const VERSION = '0.3.0'

/** `tools` and `webServer` are both optional: the plugin is useful without either. */
export const inject = []

export { DEFAULTS }

/** The keys `DEFAULTS` documents, exposed so a test can keep the two honest. */
export const DEFAULT_CONFIG_KEYS = Object.keys(DEFAULTS)

/**
 * The Config schema, assigned inside `apply()`.
 *
 * Declared with `let` on purpose: the Loader reads the module namespace after
 * `apply` returns, so this assignment is visible to it while staying out of the
 * import-time evaluation (which has no profile to anchor resolution to).
 */
export let Config

/** A volatile config reference: `{ get(), [Symbol.for('cosmokit.volatile.write')]() }`. */
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

function isVolatileRef(value) {
  return typeof value === 'object' && value !== null && VOLATILE_WRITE in value
}

/**
 * The profile directory, used only to anchor module resolution.
 *
 * `profileContext` is the authority: `packages/boot/app-boot/src/profile-context.ts`
 * defines `dir` (the profile) and `installAnchor` (a file inside the dsh app
 * package, whose directory declares schemastery as a dependency). Both resolve
 * the builder; whichever the host provides is used first, and the env/argv
 * fallbacks exist only for hosts that mount this plugin without a
 * `profileContext` (tests, lean compositions).
 */
function profileDirOf(ctx) {
  const profile = safe(() => ctx?.get?.('profileContext'))
  const reported = profile?.installAnchor
  if (typeof reported === 'string' && reported !== '') {
    return reported.endsWith('package.json') ? dirname(reported) : reported
  }
  const dir = profile?.dir
  if (typeof dir === 'string' && dir !== '') return dir
  const home = process.env.DSH_HOME
  if (typeof home === 'string' && home !== '') return join(home, 'profiles', 'web')
  return undefined
}

function safe(callback) {
  try {
    return callback()
  } catch {
    return undefined
  }
}

/**
 * Build `Config` from the profile's schemastery.
 *
 * One attempt, no candidate sweep: a sweep would report success from a
 * directory that is not the installation, which is precisely the failure being
 * guarded against. When it fails the reason is logged — a silent failure here
 * means the whole settings form disappears with no trace.
 */
function initConfig(profileDir, logger) {
  if (profileDir === undefined) {
    logger?.warn?.('dsh-global-todo-connector: settings unavailable, no profile directory to anchor module resolution')
    return
  }
  let schema
  try {
    const fromProfile = createRequire(join(profileDir, 'package.json'))
    const loaded = fromProfile('@deepseek-ai/schemastery')
    schema = typeof loaded === 'function' ? loaded : loaded?.default
  } catch (error) {
    logger?.warn?.(
      `dsh-global-todo-connector: settings unavailable, @deepseek-ai/schemastery does not resolve from ${profileDir} (${error?.message ?? error})`,
    )
    return
  }
  if (typeof schema?.object !== 'function') {
    logger?.warn?.(`dsh-global-todo-connector: settings unavailable, unexpected schemastery export from ${profileDir}`)
    return
  }
  try {
    Config = buildConfigSchema(schema, DEFAULTS)
  } catch (error) {
    logger?.warn?.(`dsh-global-todo-connector: settings unavailable, schema rejected (${error?.message ?? error})`)
  }
}

/** Merge a partial config over the defaults, one level deep for `hub`.
 *
 * When the Config schema is active, cordis hands `apply` volatile references
 * (settings-page edits land without a restart). They are unwrapped here — the
 * same way the official llm-deepseek plugin's `plainOptions` does — so the rest
 * of the plugin keeps working with plain values. */
export function resolveConfig(config = {}) {
  const plain = {}
  for (const [key, value] of Object.entries(config ?? {})) plain[key] = isVolatileRef(value) ? value.get() : value
  if (plain.hub !== undefined && typeof plain.hub === 'object') {
    for (const [key, value] of Object.entries(plain.hub)) plain.hub[key] = isVolatileRef(value) ? value.get() : value
  }
  return {
    ...DEFAULTS,
    ...plain,
    hub: { ...DEFAULTS.hub, ...(plain.hub ?? {}) },
    // Internal marker, never read from user config: lets `status()` report
    // whether the settings form has a schema to bind to. Prefixed so a user key
    // cannot collide with it.
    __hasSchema: Config !== undefined,
  }
}

/**
 * Is `dsh-global-todo` present?
 *
 * Checked against the Loader entry list first (authoritative while the host is
 * running), then against the store file on disk (authoritative when this plugin
 * loads before the todo plugin, which happens in some compositions).
 */
async function detectGlobalTodo(ctx, config) {
  try {
    const loader = ctx?.loader
    for (const entry of loader?.entries?.() ?? []) {
      const moduleName = String(entry?.options?.name ?? '')
      if (moduleName === 'dsh-global-todo' || moduleName.startsWith('dsh-global-todo@')) {
        return { found: true, via: `loader:${entry.options.id ?? moduleName}` }
      }
    }
  } catch {
    /* a loader without entries() is not a reason to refuse to start */
  }
  try {
    await access(resolveStorePath(config))
    return { found: true, via: 'store-file' }
  } catch {
    return { found: false, via: 'none' }
  }
}

/** Detection, exported for tests: the plugin's whole gating rule lives here. */
export const detectGlobalTodoForTests = detectGlobalTodo

/**
 * @param {object} ctx cordis context
 * @param {object} [config]
 */
export function apply(ctx, config = {}) {
  const logger = ctx?.logger ?? console

  // Build the schema first: cordis validated `config` against whatever `Config`
  // held at import time (nothing), and the settings service reads the namespace
  // after we return. Filling it here is the only window that satisfies both.
  initConfig(profileDirOf(ctx), logger)

  const resolved = resolveConfig(config)

  // Detection is async; the rest of `apply` must be synchronous so cordis can
  // attribute every registration to this fiber.
  //
  // `ready` is the single place the manager comes from. Tools and routes await
  // the same promise instead of reaching for a mutable variable, so their
  // ordering does not depend on which `then` was queued first.
  const ready = detectGlobalTodo(ctx, resolved).then(
    async (result) => {
      if (!result.found) {
        logger.warn?.(
          'dsh-global-todo-connector：没检测到 dsh-global-todo（既没有它的 Loader 条目，也没有它的存储文件），本插件不启动。',
        )
        return null
      }
      try {
        const manager = createManager({ config: resolved, logger })
        logger.info?.(`dsh-global-todo-connector：已连接 dsh-global-todo（${result.via}）`)
        if (resolved.schedule !== false) {
          const started = await manager.start()
          logger.info?.(`dsh-global-todo-connector：排定 ${started.scheduled} 个定时连接器`)
        }
        return manager
      } catch (error) {
        // A broken connector directory must not take the host down.
        logger.error?.(`dsh-global-todo-connector 启动失败：${error?.message ?? error}`)
        return null
      }
    },
    (error) => {
      logger.warn?.(`dsh-global-todo-connector：检测 dsh-global-todo 失败（${error?.message ?? error}），本插件不启动。`)
      return null
    },
  )

  ctx.effect(() => {
    let disposed = false
    ready.then((manager) => {
      if (disposed) manager?.stop()
    })
    return () => {
      disposed = true
      ready.then((manager) => manager?.stop(), () => {})
    }
  }, 'dsh-global-todo-connector:manager')

  if (resolved.tools !== false) {
    ctx.inject(['tools'], (toolCtx) => {
      toolCtx.effect(() => {
        let disposers = []
        let cancelled = false
        ready.then((manager) => {
          if (cancelled || manager === null) return
          try {
            const definitions = createTools(manager, { logger })
            disposers = definitions.map((definition) => toolCtx.tools.register(definition))
            logger.info?.(`dsh-global-todo-connector：注册了 ${definitions.length} 个工具`)
          } catch (error) {
            logger.error?.(`dsh-global-todo-connector：注册工具失败：${error?.message ?? error}`)
          }
        })
        return () => {
          cancelled = true
          for (const dispose of disposers) {
            try {
              dispose?.()
            } catch {
              /* a failed cleanup must not mask the next one */
            }
          }
          disposers = []
        }
      }, 'dsh-global-todo-connector:tools')
    })
  }

  if (resolved.routes !== false) {
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => {
        let disposers = []
        let cancelled = false
        ready.then((manager) => {
          if (cancelled || manager === null) return
          try {
            const routes = createRoutes({ manager, logger })
            disposers = routes.map((route) => webCtx.webServer.register(route))
            logger.info?.(`dsh-global-todo-connector：注册了 ${routes.length} 条 HTTP 路由`)
          } catch (error) {
            logger.error?.(`dsh-global-todo-connector：注册路由失败：${error?.message ?? error}`)
          }
        })
        return () => {
          cancelled = true
          for (const dispose of disposers) {
            try {
              dispose?.()
            } catch {
              /* ignore */
            }
          }
          disposers = []
        }
      }, 'dsh-global-todo-connector:routes')
    })
  }

  // Teach the model when the connector platform is worth reaching for. Without
  // this the tools exist but the model has no reason to prefer them over
  // hand-editing JSON.
  ctx.inject(['systemPrompt'], (promptCtx) => {
    promptCtx.effect(() => {
      const dispose = promptCtx.systemPrompt.section({
        name: 'dsh-global-todo-connector:guidance',
        order: 3045,
        text: [
          '全局待办的连接器（dsh-global-todo-connector）：',
          '- 用户要把 DSH 的待办接到外部系统（飞书/钉钉/TaskWarrior/Todoist/自建 REST）时，用 dsh_connector_* 工具写 YAML 连接器，不要手写 JSON 存储。',
          '- 新建连接器：先 dsh_connector_scaffold 拿骨架，改完 dsh_connector_validate，再 dsh_connector_write；write 会拒绝不能解析的文件。',
          '- 连接器默认停用（enabled: false）；确认没问题后改成 true，或用 dsh_connector_sync 手动跑一次。',
          '- 连接器只同步带 client:<客户端名> 标签的待办，不会影响其它待办；远端消失的条目只报告为 unlinked，不会自动删除。',
          '- 配置界面在「设置 → 通用 → 全局待办连接器」，也可以从插件详情页那一行进入；两处是同一份表单。',
        ].join('\n'),
      })
      return () => dispose?.()
    }, 'dsh-global-todo-connector:guidance')
  })
}

// Re-exported for tests that assert the schema exists without a Host.

// No default export: the Loader's unwrapExports() prefers `exports.default`,
// which would hide the named `Config` export from the settings service
// (entry.fiber.runtime.Config). With only named exports the namespace itself
// is used, so both `apply` and `Config` are visible.
