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
 *   3. `Config` is evaluated at **module load**, and the builder is resolved
 *      from an anchor that exists at load time. Both halves are load-bearing:
 *      cordis snapshots `plugin.Config` into `fiber.runtime` inside
 *      `registry.plugin()` (`vendor/cordis/src/registry.ts:326`), which runs
 *      *before* `apply()`, so a schema assigned inside `apply` never reaches
 *      the settings service — the namespace is then simply absent and the
 *      settings page never appears, with no error anywhere. A bare
 *      `import '@deepseek-ai/schemastery'` is equally unusable: a link-installed
 *      plugin is normalized to its checkout path, and Node walks up from there.
 *
 * The plugin deliberately imports nothing from `@deepseek-ai/*`: tools use raw
 * JSON Schema and routes use the plain `webServer.register` contract, which is
 * what keeps this working across 0.2.x releases and in lean compositions that
 * do not load the agent preset.
 */

import { access } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'

import { createManager } from './manager.js'
import { createRoutes } from './routes.js'
import { createTools } from './tools.js'
import { resolveStorePath } from './store.js'
import { buildConfigSchema } from './schema.js'
import { DEFAULTS } from './defaults.js'

export const name = 'dsh-global-todo-connector'
export const VERSION = '0.3.2'

/** `tools` and `webServer` are both optional: the plugin is useful without either. */
export const inject = []

export { DEFAULTS }

/** The keys `DEFAULTS` documents, exposed so a test can keep the two honest. */
export const DEFAULT_CONFIG_KEYS = Object.keys(DEFAULTS)

/**
 * `@deepseek-ai/dsh`'s manifest name. The installation directory is identified
 * by this string, not by a directory shape: the dev checkout keeps the package
 * at `apps/cli`, a packaged runtime keeps it under `node_modules`.
 */
const DSH_PACKAGE_NAME = '@deepseek-ai/dsh'

/**
 * Read a manifest's `name` without throwing.
 *
 * @param {string} dir candidate package directory
 * @returns {string|undefined} the manifest name, or undefined when unreadable
 */
function packageNameOf(dir) {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    return typeof manifest?.name === 'string' ? manifest.name : undefined
  } catch {
    return undefined
  }
}

/**
 * Walk up from a file until the enclosing package is the dsh installation.
 *
 * This is ordinary Node package lookup, not a search: a package owns every file
 * below its directory, so the first manifest found while walking up *is* the
 * package that file belongs to. The hop limit only bounds malformed trees.
 *
 * @param {string} file a file inside the installation
 * @returns {string|undefined} the installation directory
 */
function walkToDsh(file) {
  let dir = dirname(resolve(file))
  for (let hops = 0; hops < 12; hops += 1) {
    if (packageNameOf(dir) === DSH_PACKAGE_NAME) return dir
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
  return undefined
}

/**
 * The installation directory, resolved from facts available at import time.
 *
 * Two facts can establish it, and each is a fact rather than a preference:
 *
 *   1. `DSH_INSTALL_DIR`, when the directory it names really is the dsh
 *      package. The value is inherited by child processes, so it can outlive
 *      the checkout it points at — hence the manifest check.
 *   2. `process.argv[1]`, the file Node was invoked with. `dsh` runs as
 *      `node --import tsx/esm <cli>/bin.ts`, so that file is inside the
 *      installation by construction.
 *
 * The Electron `resources/app.asar` layout is deliberately absent: it cannot be
 * verified from inside a plugin, and reaching for a path that might exist is
 * exactly the failure this function exists to avoid.
 *
 * @returns {string|undefined} the installation directory
 */
function installAnchor() {
  const fromEnv = process.env.DSH_INSTALL_DIR
  if (typeof fromEnv === 'string' && fromEnv !== '' && packageNameOf(fromEnv) === DSH_PACKAGE_NAME) return fromEnv
  if (process.argv[1] !== undefined) {
    const fromArgv = walkToDsh(process.argv[1])
    if (fromArgv !== undefined) return fromArgv
  }
  return undefined
}

/**
 * Load the schema builder from the installation, once, at module load.
 *
 * One attempt, no candidate sweep: `@deepseek-ai/dsh` declares schemastery as a
 * dependency, so wherever that package resolves, schemastery resolves too. A
 * sweep would report success from a directory that is not the installation,
 * which is precisely the failure being guarded against.
 *
 * @returns {Function|undefined} schemastery's builder
 */
function loadSchemastery() {
  const anchor = installAnchor()
  if (anchor === undefined) return undefined
  try {
    const requireFromAnchor = createRequire(join(anchor, 'package.json'))
    const loaded = requireFromAnchor('@deepseek-ai/schemastery')
    const builder = typeof loaded === 'function' ? loaded : loaded?.default
    return typeof builder?.object === 'function' ? builder : undefined
  } catch {
    return undefined
  }
}

/** A volatile config reference: `{ get(), [Symbol.for('cosmokit.volatile.write')]() }`. */
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

function isVolatileRef(value) {
  return typeof value === 'object' && value !== null && VOLATILE_WRITE in value
}

/**
 * Does the running host's `profileContext` agree with the load-time anchor?
 *
 * `profileContext.installAnchor` is the authoritative answer, but it only
 * exists once `apply(ctx)` runs — long after the schema had to be built. So it
 * is used here for **verification**, not resolution: a mismatch means the
 * schema was built against the wrong installation (a stale `DSH_INSTALL_DIR`
 * inherited from a previous checkout, say), and the form may be attached to a
 * schema the host did not expect. Nothing can be repaired at this point, so the
 * mismatch is logged.
 *
 * @param {object} ctx cordis context
 * @param {object|undefined} logger
 */
function verifyAnchor(ctx, logger) {
  const profile = safe(() => ctx?.get?.('profileContext'))
  const reported = profile?.installAnchor
  if (typeof reported !== 'string' || reported === '') return
  const expected = reported.endsWith('package.json') ? dirname(reported) : reported
  const actual = installAnchor()
  if (actual === undefined) return
  if (resolve(actual) === resolve(expected)) return
  logger?.warn?.(
    `dsh-global-todo-connector: settings schema was built against ${actual}, but the host reports ${expected}`,
  )
}

function safe(callback) {
  try {
    return callback()
  } catch {
    return undefined
  }
}

/**
 * The config schema.
 *
 * Evaluated at module load — see the header. `undefined` when the installation
 * cannot be found; cordis then skips validation entirely and the plugin runs
 * with its defaults, which is survivable but leaves the settings form missing,
 * so `apply()` warns.
 */
export const Config = (() => {
  const builder = loadSchemastery()
  if (builder === undefined) return undefined
  try {
    return buildConfigSchema(builder, DEFAULTS)
  } catch {
    return undefined
  }
})()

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

  // The schema was built at module load, before cordis snapshotted it into the
  // fiber runtime. Nothing here can change it — that is the point. What can
  // still be checked is whether it was built against the same installation the
  // host reports.
  if (Config === undefined) {
    logger?.warn?.(
      'dsh-global-todo-connector: settings unavailable, the dsh installation was not found from DSH_INSTALL_DIR or process.argv[1] — the config form will be missing',
    )
  } else {
    verifyAnchor(ctx, logger)
  }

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
