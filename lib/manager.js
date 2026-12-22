/**
 * The connector registry: the thing the tools and the HTTP routes both talk to.
 *
 * Responsibilities, in the order they matter:
 *
 *   1. Keep connector files on disk as YAML in one directory, so the user can
 *      edit them with an editor, diff them with git, and move them between
 *      machines without the plugin getting in the way.
 *   2. Validate every file before it is accepted, and refuse to save a
 *      connector that could not run — a bad file discovered at 3 a.m. by a
 *      timer is much worse than a rejected write right now.
 *   3. Run connectors on a schedule and on demand, with the engine doing the
 *      actual pull/push work.
 *   4. Remember what happened: a bounded run log on disk, plus the in-memory
 *      copy the panel shows.
 *
 * Nothing here writes todos; that is `engine.js`'s job, and it does it through
 * `store.js`'s lock.
 */

import { watch } from 'node:fs'
import { appendFile, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { ConnectorError } from './errors.js'
import { parseCron, describeCron, MINUTE_MS } from './cron.js'
import { parseConnector, stringifyConnector, scaffoldConnector } from './connector.js'
import { createStore, resolvePluginDir, resolveStorePath } from './store.js'
import { createEngine } from './engine.js'
import { createHubClient } from './hub.js'
import { createFileProxy } from './fileproxy.js'
import { createMirror, MIRROR_DEFAULT_INTERVAL_MS } from './mirror.js'

/** Only these suffixes are treated as connector files. */
const CONNECTOR_SUFFIXES = ['.yaml', '.yml']
const CONNECTOR_DIR = 'connectors'
const STATE_DIR = 'state'
const RUN_LOG = 'runs.jsonl'
/** Keep the on-disk run log bounded; it is a diagnostic, not an audit trail. */
const RUN_LOG_LIMIT = 500
/** Compact the log once it passes this size; ~500 records of compacted detail. */
const RUN_LOG_MAX_BYTES = 2 * 1024 * 1024
/** How many skipped records a persisted report keeps as a sample. */
const RUN_LOG_SKIPPED_SAMPLE = 3
const DEFAULT_HUB_TIMEOUT = 8000

/** Parse hub connection options out of config/env once, before any I/O. */
function hubOptionsFrom(config) {
  const raw = config.hub ?? {}
  const url = String(raw.url ?? process.env.GTC_HUB_URL ?? '').trim()
  if (url === '') return null
  return {
    url,
    token: String(raw.token ?? process.env.GTC_HUB_TOKEN ?? '').trim(),
    instance: String(raw.instance ?? '').trim() || undefined,
    timeoutMs: Number.isFinite(raw.timeoutMs) ? raw.timeoutMs : DEFAULT_HUB_TIMEOUT,
  }
}

/**
 * @param {object} options
 * @param {object} options.config plugin config from cordis
 * @param {{ info: Function, warn: Function, error: Function }} options.logger
 * @param {() => number} [options.now]
 */
export function createManager({ config = {}, logger, now = () => Date.now() }) {
  const pluginDir = resolvePluginDir(config)
  const connectorDir = path.join(pluginDir, CONNECTOR_DIR)
  const stateDir = path.join(pluginDir, STATE_DIR)
  const runLogFile = path.join(pluginDir, RUN_LOG)
  const hubOptionsCached = hubOptionsFrom(config)

  // v2 §3.2: fileProxy selects how the engine reaches todos.json. '' (default)
  // keeps the v1 local file lock; 'hub' routes reads/writes through the hub's
  // file-manager. Fail-fast: if the proxy is requested but the hub is not
  // configured, refuse to build the proxied store instead of silently falling
  // back — mixed access (this instance proxied, that one direct) would corrupt
  // the CAS revision bookkeeping.
  const fileProxyMode = String(config.fileProxy ?? '').trim().toLowerCase()
  if (fileProxyMode !== '' && fileProxyMode !== 'hub') {
    throw new ConnectorError('invalid-request', `config.fileProxy 只能是 '' 或 'hub'，收到：${config.fileProxy}`)
  }
  const hubClientShared = hubOptionsCached === null ? null : createHubClient(hubOptionsCached)
  // The unconfigured-proxy guard: a callable that always throws, so any use of
  // the proxied store fails fast with a clear reason instead of acting on a
  // hub that does not exist.
  function unconfiguredProxy() {
    throw new ConnectorError(
      'hub-unavailable',
      'config.fileProxy 是 hub，但没有配置 hub.url：请在插件配置里设置 hub.url，或设置 GTC_HUB_URL 环境变量',
    )
  }
  function proxyClient() {
    return hubClientShared ?? { readFile: unconfiguredProxy, putFile: unconfiguredProxy }
  }
  // V2 hub ↔ local mirror. With fileProxy='hub' the hub's file-manager is the
  // engine's todo store, while the upstream dsh-global-todo plugin still reads
  // and writes the local todos.json; the mirror reconciles the two both ways.
  // The mirror always talks to a LOCAL createStore instance (never the hub
  // proxy) so its local write-back cannot loop through the hub.
  const hubConfig = config.hub ?? {}
  const rawMirrorInterval = hubConfig.mirrorIntervalMs
  let mirrorIntervalMs = MIRROR_DEFAULT_INTERVAL_MS
  if (rawMirrorInterval !== undefined && rawMirrorInterval !== null && rawMirrorInterval !== '') {
    if (!Number.isFinite(rawMirrorInterval) || rawMirrorInterval <= 0) {
      throw new ConnectorError('invalid-request', `config.hub.mirrorIntervalMs 必须是正数，收到：${rawMirrorInterval}`)
    }
    mirrorIntervalMs = rawMirrorInterval
  }
  const localStore = createStore({ file: resolveStorePath(config), logger })
  const store =
    fileProxyMode === 'hub'
      ? createFileProxy({ hubClient: proxyClient(), logger })
      : localStore
  if (fileProxyMode === 'hub') logger?.info?.('fileProxy=hub：todos.json 读写经 hub file-manager 代理（实验性）')
  const mirrorEnabled = hubOptionsCached !== null && hubConfig.mirror !== false
  const mirror = mirrorEnabled
    ? createMirror({ localStore, hubClient: hubClientShared, logger, now, intervalMs: mirrorIntervalMs, name: 'todo-store' })
    : null
  /** Status reported when no mirror exists (hub not configured or hub.mirror=false). */
  const disabledMirrorStatus = () => ({
    enabled: false,
    name: 'todo-store',
    intervalMs: mirrorIntervalMs,
    started: false,
    lastSyncAt: null,
    lastError: null,
    lastHubRevision: null,
    lastLocalRevision: null,
    cycles: 0,
    hubWrites: 0,
    localWrites: 0,
    hubChanges: 0,
    localChanges: 0,
  })
  const configHasSchema = config?.__hasSchema === true
  const engine = createEngine({ store, stateDir, logger, now, hubClient: hubClientShared })

  /** name → timer handle for scheduled connectors */
  const timers = new Map()
  /** name → epoch ms when the armed timer fires (timers expose no such field) */
  const nextRuns = new Map()
  let bootTimer = null
  let started = false
  /** fs.watch handle for the connector directory (external edits → reschedule). */
  let dirWatcher = null
  /** Pending debounce for the directory watcher. */
  let debounceTimer = null

  function hubOptions() {
    return hubOptionsCached
  }

  function requireHub() {
    if (hubClientShared !== null) return hubClientShared
    if (hubOptionsCached === null) {
      throw new ConnectorError('hub-unavailable', '没有配置 hub：请在插件配置里设置 hub.url，或设置 GTC_HUB_URL 环境变量')
    }
    return createHubClient(hubOptionsCached)
  }

  // -- files ---------------------------------------------------------------

  async function ensureDirs() {
    await mkdir(connectorDir, { recursive: true })
    await mkdir(stateDir, { recursive: true })
  }

  function fileOf(name) {
    return path.join(connectorDir, `${name}.yaml`)
  }

  /** List connector files without parsing them (cheap enough for a panel). */
  async function listFiles() {
    let entries
    try {
      entries = await readdir(connectorDir, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw new ConnectorError('store-unwritable', `读不了连接器目录 ${connectorDir}：${error?.message ?? error}`)
    }
    const out = []
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const ext = path.extname(entry.name).toLowerCase()
      if (!CONNECTOR_SUFFIXES.includes(ext)) continue
      out.push({ name: path.basename(entry.name, ext), file: path.join(connectorDir, entry.name) })
    }
    out.sort((a, b) => a.name.localeCompare(b.name))
    return out
  }

  /**
   * Read and validate one connector.
   *
   * Returns the normalized connector plus the raw text and the parsed YAML —
   * the panel shows the raw text, the tools work on the normalized form.
   */
  async function readConnector(name) {
    const candidates = [fileOf(name), path.join(connectorDir, `${name}.yml`)]
    for (const file of candidates) {
      let text
      try {
        text = await readFile(file, 'utf8')
      } catch (error) {
        if (error?.code === 'ENOENT') continue
        throw new ConnectorError('store-unwritable', `读不了 ${file}：${error?.message ?? error}`)
      }
      const connector = parseConnector(text, { source: file })
      return { name, file, text, yaml: connector, source: file }
    }
    throw new ConnectorError('not-found', `连接器 ${name} 不存在（找过 ${candidates.join(' 和 ')}）`, { name })
  }

  /** All connector files, each parsed; a broken file is reported, not thrown. */
  /**
   * A one-line description of a connector's timing, for humans.
   *
   * @param {{ everyMinutes: number, cron: string }} schedule
   * @returns {string} '' when the connector has no timer
   */
  function describeSchedule(schedule) {
    if (typeof schedule.cron === 'string' && schedule.cron !== '') return describeCron(schedule.cron)
    if (schedule.everyMinutes > 0) return `每 ${schedule.everyMinutes} 分钟`
    return ''
  }

  /**
   * When the timer for this connector will fire next, as epoch milliseconds.
   *
   * Node timers expose no "fire at" property, so the value is recorded by
   * `reschedule()` itself. Reporting the truth here matters: the panel claims a
   * connector is scheduled, and a user should be able to see that the claim
   * comes from an armed timer rather than from a config field.
   *
   * @param {string} name
   * @returns {number | null}
   */
  function nextRunAt(name) {
    return nextRuns.get(name) ?? null
  }

  async function listConnectors() {
    const files = await listFiles()
    const out = []
    for (const entry of files) {
      try {
        const loaded = await readConnector(entry.name)
        const schedule = loaded.yaml.connector.schedule
        out.push({
          name: entry.name,
          file: entry.file,
          enabled: loaded.yaml.connector.enabled,
          direction: loaded.yaml.connector.direction,
          label: loaded.yaml.connector.label,
          client: loaded.yaml.client.name,
          kind: loaded.yaml.client.executor.kind,
          everyMinutes: schedule.everyMinutes,
          cron: schedule.cron,
          // Human-readable timing, so `dsh_connector_list` and the panel show
          // "每天 09:30" instead of asking the reader to parse a crontab by eye.
          scheduleLabel: describeSchedule(schedule),
          // When the armed timer fires next. Absent when nothing is scheduled
          // (disabled connector, no timer, or handed to the hub watcher).
          nextRunAt: nextRunAt(entry.name),
          conflicts: loaded.yaml.connector.conflict,
          ok: true,
        })
      } catch (error) {
        out.push({ name: entry.name, file: entry.file, ok: false, error: error?.message ?? String(error) })
      }
    }
    return out
  }

  /**
   * Validate YAML without saving it.
   *
   * The result is deliberately chatty: the first failure plus a list of what
   * was understood, because "invalid-connector: client.executor.pull：必填" is
   * only half an answer.
   */
  function validate(yamlText, options = {}) {
    const source = options.source ?? '<inline>'
    try {
      const connector = parseConnector(yamlText, { source })
      return {
        ok: true,
        connector: {
          name: connector.connector.name,
          direction: connector.connector.direction,
          executor: connector.client.executor.kind,
          tag: connector.tag,
          pushScope: connector.pushScope,
          requiresPull: connector.requiresPull,
          requiresPush: connector.requiresPush,
          pullFields: Object.keys(connector.mapping.pull),
        },
      }
    } catch (error) {
      throw error
    }
  }

  /**
   * Save a connector, refusing anything that does not parse.
   *
   * `revision` is intentionally absent here: connector files are local and the
   * hub is the only place with optimistic locking.
   */
  async function writeConnector(name, yamlText) {
    const connector = parseConnector(yamlText, { source: `connectors/${name}.yaml` })
    if (connector.connector.name !== name) {
      throw new ConnectorError(
        'invalid-connector',
        `文件名是 ${name}，但 YAML 里的 connector.name 是 ${connector.connector.name}；两者必须一致（文件名就是连接器 id）`,
        { field: 'connector.name' },
      )
    }
    await ensureDirs()
    const file = fileOf(name)
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`
    let handle
    try {
      handle = await open(temp, 'w', 0o600)
      await handle.writeFile(yamlText.endsWith('\n') ? yamlText : `${yamlText}\n`, 'utf8')
      await handle.sync().catch(() => {})
    } finally {
      await handle?.close().catch(() => {})
    }
    await rename(temp, file)
    reschedule(connector)
    return { name, file, connector }
  }

  async function deleteConnector(name) {
    const file = fileOf(name)
    try {
      await rm(file, { force: false })
    } catch (error) {
      if (error?.code === 'ENOENT') {
        // Try the .yml spelling before declaring it missing.
        try {
          await rm(path.join(connectorDir, `${name}.yml`), { force: false })
          return { name, deleted: true }
        } catch (inner) {
          if (inner?.code === 'ENOENT') throw new ConnectorError('not-found', `连接器 ${name} 不存在`, { name })
          throw inner
        }
      }
      throw error
    }
    clearTimer(name)
    return { name, deleted: true }
  }

  /** A starting point a human can edit. Never enabled by default. */
  function scaffold(options = {}) {
    return scaffoldConnector(options)
  }

  // -- runs ----------------------------------------------------------------

  /**
   * Bound the per-record detail that reaches the run log.
   *
   * `skipped` carries one entry per remote record, so a downstream system with
   * 34 finished tasks produced 34 "not imported" lines on *every* run — the
   * same 34, forever. They dominated the file (1.9 MB for 444 runs) and pushed
   * the one line worth reading out of view. The count is the part that answers
   * "is my connector doing something odd"; the roster does not.
   *
   * Only the persisted copy is bounded. The report handed back to the caller is
   * untouched, so a manual sync still lists every skipped record.
   */
  function compactReport(report) {
    if (report === null || typeof report !== 'object') return report
    const compact = (part) => {
      if (part === null || typeof part !== 'object' || !Array.isArray(part.skipped)) return part
      if (part.skipped.length <= RUN_LOG_SKIPPED_SAMPLE) return part
      return {
        ...part,
        skipped: part.skipped.slice(0, RUN_LOG_SKIPPED_SAMPLE),
        skippedTotal: part.skipped.length,
      }
    }
    if (!Array.isArray(report.parts)) return compact(report)
    return { ...report, parts: report.parts.map(compact) }
  }

  async function appendRun(entry) {
    // The file is the single source of truth: `lastRuns` reads it back, so an
    // in-memory mirror would only be a second copy that can disagree after a
    // reload. Keeping < 500 lines makes reading it cheap.
    try {
      await ensureDirs()
      await appendFile(runLogFile, `${JSON.stringify(entry)}\n`, 'utf8')
      await trimRunLog()
    } catch (error) {
      // A full disk must not fail a sync that already succeeded.
      logger?.warn?.(`写运行日志失败：${error?.message ?? error}`)
    }
  }

  /**
   * Keep the run log bounded.
   *
   * Trimming on every write would rewrite the file on every sync; instead the
   * file is allowed to grow past a byte budget and then compacted in one pass.
   * The budget is a size rather than a multiple of the line count because line
   * size varies by two orders of magnitude between a quiet run and one that had
   * to explain itself.
   */
  async function trimRunLog() {
    const info = await stat(runLogFile).catch(() => null)
    if (info === null || info.size < RUN_LOG_MAX_BYTES) return
    const text = await readFile(runLogFile, 'utf8')
    const lines = text.split('\n').filter((line) => line.trim() !== '')
    if (lines.length <= RUN_LOG_LIMIT) return
    const kept = lines.slice(-RUN_LOG_LIMIT).join('\n')
    const temp = `${runLogFile}.${process.pid}.trim.tmp`
    await writeFile(temp, `${kept}\n`, 'utf8')
    await rename(temp, runLogFile)
  }

  async function readRunLog(limit = 50) {
    try {
      const text = await readFile(runLogFile, 'utf8')
      const lines = text.split('\n').filter((line) => line.trim() !== '')
      const out = []
      for (const line of lines.slice(-limit)) {
        try {
          out.push(JSON.parse(line))
        } catch {
          /* skip a torn line */
        }
      }
      return out.reverse()
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw new ConnectorError('store-unwritable', `读不了运行日志 ${runLogFile}：${error?.message ?? error}`)
    }
  }

  /**
   * Run one connector now.
   *
   * The report is written to the run log and to the hub when one is configured;
   * failures are converted into a report with `ok: false` so a timer can log
   * them without a try/catch at every call site.
   */
  async function sync(name, options = {}) {
    const loaded = await readConnector(name)
    const connector = loaded.yaml
    const startedAt = now()
    const reason = options.reason ?? 'manual'
    let report
    let failure = null
    // V2: pull locally-created/edited todos into the hub before the engine runs
    // when the engine reads the hub (fileProxy='hub'). Otherwise a todo the
    // Agent just added to the local todos.json would be invisible to this sync
    // until the next mirror tick, and a `sync` right after adding would miss it.
    if (mirror !== null) {
      try {
        await mirror.reconcile()
      } catch (error) {
        logger?.warn?.(`todo-store 镜像预同步失败：${error?.message ?? error}`)
      }
    }
    try {
      report = await engine.sync(connector, { dryRun: options.dryRun === true, reason })
    } catch (error) {
      failure = error
      report = {
        connector: name,
        label: connector.connector.label,
        direction: connector.connector.direction,
        dryRun: options.dryRun === true,
        reason,
        startedAt,
        finishedAt: now(),
        durationMs: now() - startedAt,
        failed: true,
        failureReason: error?.reason ?? 'internal',
        error: error?.message ?? String(error),
      }
    }
    const entry = {
      at: now(),
      connector: name,
      reason,
      dryRun: options.dryRun === true,
      ok: failure === null,
      failed: failure !== null,
      ...(failure === null ? {} : { failureReason: report.failureReason, error: report.error }),
      report,
    }
    // One compacted copy feeds both sinks: the hub would otherwise store the
    // same unbounded roster the local log refuses to.
    const persisted = { ...entry, report: compactReport(report) }
    await appendRun(persisted)
    await mirrorRunToHub(name, persisted)
    // V2 write-back: a connector sync may have changed the hub's todo-store
    // (fileProxy='hub'), so reconcile now and let the local todos.json catch up
    // immediately instead of waiting for the mirror timer. Best-effort: the
    // mirror records its own failure in status().lastError, and a broken mirror
    // must not mask (or replace) the connector run's own outcome.
    if (mirror !== null) {
      try {
        await mirror.reconcile()
      } catch (error) {
        logger?.warn?.(`todo-store 镜像回写失败：${error?.message ?? error}`)
      }
    }
    if (failure !== null) throw failure
    return report
  }

  async function mirrorRunToHub(name, entry) {
    const options = hubOptions()
    if (options === null) return
    try {
      const hub = createHubClient(options)
      await hub.addRun(name, entry)
    } catch (error) {
      // The hub is a convenience; a run that succeeded locally stays succeeded.
      logger?.warn?.(`把运行结果写进 hub 失败：${error?.message ?? error}`)
    }
  }

  async function lastRuns(name, limit = 20) {
    const log = await readRunLog(RUN_LOG_LIMIT)
    const filtered = name === undefined ? log : log.filter((entry) => entry.connector === name)
    return filtered.slice(0, limit)
  }

  // -- scheduling ----------------------------------------------------------

  function clearTimer(name) {
    const handle = timers.get(name)
    if (handle !== undefined) {
      clearTimeout(handle)
      timers.delete(name)
    }
    nextRuns.delete(name)
  }

  /**
   * The next wall-clock instant this connector should run, or `null` when it has
   * no timer.
   *
   * v1.2 adds `schedule.cron`. The two forms differ in one important way: an
   * interval is relative ("15 minutes from now, then again"), a crontab entry is
   * absolute ("09:30 every weekday"), so the delay has to be recomputed after
   * every run instead of reusing a fixed period. Both feed the same `tick`.
   *
   * @param {object} schedule a normalized `connector.schedule`
   * @param {number} from epoch milliseconds to search from
   * @returns {{ at: number, delayMs: number, label: string } | null}
   */
  function nextRunOf(schedule, from) {
    if (typeof schedule.cron === 'string' && schedule.cron !== '') {
      const cron = parseCron(schedule.cron)
      const at = cron.next(from)
      if (at === null) {
        // Reachable only for a date that never occurs (30 February). The file was
        // accepted because the expression itself is well-formed, so warn instead
        // of silently never running.
        logger?.warn?.(`cron "${schedule.cron}" 在五年内不会触发，请检查日期组合`)
        return null
      }
      // Never schedule in the past, and keep at least one second of slack so a
      // clock that ticks backwards does not produce a zero-delay busy loop.
      const delayMs = Math.max(1000, at - from)
      return { at, delayMs, label: describeCron(schedule.cron) }
    }
    const minutes = schedule.everyMinutes
    if (!Number.isInteger(minutes) || minutes <= 0) return null
    const delayMs = minutes * MINUTE_MS
    return { at: from + delayMs, delayMs, label: `每 ${minutes} 分钟` }
  }

  function reschedule(connector) {
    const name = connector.connector.name
    clearTimer(name)
    if (!connector.connector.enabled) return
    // v2 §3.4: watcher:hub hands the interval over to the hub's task-watcher.
    // Registration happens in start() once, not on every file write — a failing
    // hub must not turn into a retry storm inside reschedule.
    if (connector.connector.watcher === 'hub') return

    const arm = (from) => {
      const next = nextRunOf(connector.connector.schedule, from)
      if (next === null) return
      const handle = setTimeout(() => {
        // The tick is async but setTimeout cannot await it; the re-arm happens
        // inside so a slow sync never stacks runs behind itself.
        void tick()
      }, next.delayMs)
      handle.unref?.()
      timers.set(name, handle)
      nextRuns.set(name, next.at)
      return next
    }

    const tick = async () => {
      try {
        await sync(name, { reason: 'schedule' })
      } catch (error) {
        logger?.warn?.(`定时同步 ${name} 失败：${error?.message ?? error}`)
      }
      // Only re-arm if we are still the current timer for this connector: a file
      // write or a disable between the run and now must win, not be resurrected
      // by a stale tick.
      if (!timers.has(name)) return
      arm(Date.now())
    }

    arm(Date.now())
  }

  /**
   * Sync every enabled connector once, in sequence.
   *
   * Sequential on purpose: two connectors can point at the same downstream
   * (a TaskWarrior CLI and a REST mirror of it), and two concurrent writers
   * racing over one remote would make the report unreadable exactly when the
   * user pressed the button because something looked wrong. `stopOnError`
   * defaults to false so one broken connector does not hide the others.
   *
   * @param {{ dryRun?: boolean, reason?: string, names?: string[] }} [options]
   * @returns {Promise<{ results: object[], ok: number, failed: number }>}
   */
  async function syncAll(options = {}) {
    const listed = await listConnectors()
    const wanted = Array.isArray(options.names) && options.names.length > 0 ? new Set(options.names) : null
    const results = []
    for (const entry of listed) {
      if (!entry.ok || !entry.enabled) continue
      if (wanted !== null && !wanted.has(entry.name)) continue
      try {
        const report = await sync(entry.name, { dryRun: options.dryRun === true, reason: options.reason ?? 'manual' })
        results.push({ connector: entry.name, ok: true, report })
      } catch (error) {
        results.push({
          connector: entry.name,
          ok: false,
          reason: error?.reason ?? 'internal',
          error: error?.message ?? String(error),
        })
      }
    }
    return { results, ok: results.filter((item) => item.ok).length, failed: results.filter((item) => !item.ok).length }
  }

  /**
   * Rebuild the timer set from what is on disk.
   *
   * Called on start and again whenever the connector directory changes. Hand
   * editing a YAML file is a first-class workflow here (that is why the files
   * are YAML in a git-able directory), so an edit has to take effect without a
   * Host restart and without going through our own write path.
   *
   * @returns {Promise<number>} how many connectors ended up scheduled
   */
  async function rescheduleAll() {
    const files = await listFiles()
    const seen = new Set()
    let scheduled = 0
    for (const entry of files) {
      seen.add(entry.name)
      try {
        const loaded = await readConnector(entry.name)
        reschedule(loaded.yaml)
        if (loaded.yaml.connector.enabled && nextRuns.has(entry.name)) scheduled += 1
      } catch (error) {
        // A half-written file (editor save in progress) is expected here; the
        // next change event retries. Never let it kill the scheduler.
        logger?.warn?.(`跳过无法解析的连接器 ${entry.name}：${error?.message ?? error}`)
        clearTimer(entry.name)
      }
    }
    // A connector deleted behind our back must lose its timer too.
    for (const name of [...timers.keys()]) {
      if (!seen.has(name)) clearTimer(name)
    }
    return scheduled
  }

  /**
   * Watch the connector directory for external edits.
   *
   * Deliberately coarse: `fs.watch` gives no reliable event detail across
   * platforms, and a debounce is cheaper and more predictable than trying to
   * correlate filenames. 300 ms is long enough to swallow the rename that
   * follows an editor's temp-file write.
   */
  function watchConnectorDir() {
    if (dirWatcher !== null) return
    try {
      dirWatcher = watch(connectorDir, { persistent: false }, () => {
        if (debounceTimer !== null) clearTimeout(debounceTimer)
        debounceTimer = setTimeout(() => {
          debounceTimer = null
          rescheduleAll().catch((error) => logger?.warn?.(`重排定时器失败：${error?.message ?? error}`))
        }, 300)
        debounceTimer?.unref?.()
      })
    } catch (error) {
      // No inotify (container, exotic fs) — external edits then need a Host
      // restart. Say so once instead of silently degrading.
      logger?.warn?.(`无法监视连接器目录（外部改动需重启宿主才生效）：${error?.message ?? error}`)
    }
  }

  /** Start the scheduler for every enabled connector. Idempotent. */
  async function start() {
    if (started) return { started: false, scheduled: timers.size }
    started = true
    await ensureDirs()
    // V2: reconcile hub ↔ local BEFORE any scheduled or boot sync can run, so an
    // engine sync never sees an empty hub just because the first mirror cycle
    // had not happened yet. Best-effort: mirror.start() awaits its first
    // reconcile but swallows a hub failure (logged as a warning) and still arms
    // its retry timer, so a down hub cannot block plugin startup.
    if (mirror !== null) {
      try {
        await mirror.start()
      } catch (error) {
        logger?.warn?.(`启动 todo-store 镜像失败：${error?.message ?? error}`)
      }
    }
    watchConnectorDir()
    const files = await listFiles()
    let scheduled = 0
    for (const entry of files) {
      try {
        const loaded = await readConnector(entry.name)
        if (loaded.yaml.connector.enabled && loaded.yaml.connector.schedule.onBoot) {
          // Run once shortly after boot; a burst at load time would fight the
          // host's own startup work for the event loop.
          setTimeout(() => {
            sync(entry.name, { reason: 'boot' }).catch((error) => {
              logger?.warn?.(`启动同步 ${entry.name} 失败：${error?.message ?? error}`)
            })
          }, 3000)?.unref?.()
        }
        // v2 §3.4: register hub-side scheduling. Best-effort — a hub that is
        // down here must not block the plugin's own startup; the watcher table
        // on the hub side keeps the subscription until we overwrite it.
        if (loaded.yaml.connector.enabled && loaded.yaml.connector.watcher === 'hub' && hubClientShared !== null) {
          // The hub's task-watcher only speaks "every N minutes"; a crontab
          // expression has no equivalent there. Parsing refused `cron` together
          // with `watcher: hub`, so this fallback only fires for an omitted
          // interval — say so instead of pretending the cron was honoured.
          const everyMinutes = loaded.yaml.connector.schedule.everyMinutes
          hubClientShared
            .putWatcher(entry.name, {
              everyMinutes: everyMinutes > 0 ? everyMinutes : 15,
              callbackUrl: callbackUrlOf(),
              instance: hubClientShared.instance,
            })
            .then(() => logger?.info?.(`watcher 订阅已同步到 hub：${entry.name}（每 ${everyMinutes > 0 ? everyMinutes : 15} 分钟）`))
            .catch((error) => logger?.warn?.(`watcher 订阅失败（${entry.name}）：${error?.message ?? error}`))
        }
      } catch (error) {
        logger?.warn?.(`跳过无法解析的连接器 ${entry.name}：${error?.message ?? error}`)
      }
    }
    // Timers last: rescheduleAll also prunes connectors deleted behind our back,
    // and it counts both timing forms (v1.2 added `cron`, which pins
    // everyMinutes to 0 so the old per-file check missed it).
    scheduled = await rescheduleAll()
    return { started: true, scheduled }
  }

  function stop() {
    started = false
    if (mirror !== null) void mirror.stop()
    if (dirWatcher !== null) {
      try { dirWatcher.close() } catch { /* already gone */ }
      dirWatcher = null
    }
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    for (const name of [...timers.keys()]) clearTimer(name)
    if (bootTimer !== null) {
      clearTimeout(bootTimer)
      bootTimer = null
    }
  }

  /**
   * The URL the hub's watcher calls back to trigger a sync. Best-effort:
   * without a webServer we cannot know the origin, so we fall back to the
   * default DSH port — the hub's dispatch failure will name the wrong URL and
   * the run log will show it, which is the honest outcome.
   */
  function callbackUrlOf() {
    const port = process.env.DSH_PORT ?? '3080'
    return `http://127.0.0.1:${port}/api/global-todo-connector/sync`
  }

  // -- hub ----------------------------------------------------------------

  async function hubStatus() {
    const hub = requireHub()
    const health = await hub.health()
    const remote = await hub.listConnectors()
    const local = await listConnectors()
    const localNames = new Set(local.map((item) => item.name))
    return {
      url: hub.url,
      instance: hub.instance,
      health,
      remote: remote.map((entry) => ({ ...entry, local: localNames.has(entry.name) })),
      local: local.map((entry) => entry.name),
    }
  }

  async function hubPull(options = {}) {
    const hub = requireHub()
    const remote = await hub.listConnectors()
    const names = Array.isArray(options.names) && options.names.length > 0 ? options.names : remote.map((e) => e.name)
    const written = []
    const skipped = []
    for (const name of names) {
      const detail = await hub.getConnector(name)
      parseConnector(detail.yaml, { source: `hub:${name}` })
      const existing = await readFile(fileOf(name), 'utf8').catch(() => null)
      if (existing !== null && options.force !== true) {
        skipped.push({ name, reason: '本地已有同名连接器（force 可覆盖）' })
        continue
      }
      await writeConnector(name, detail.yaml)
      written.push({ name, revision: detail.revision, hash: detail.hash })
    }
    return { written, skipped }
  }

  async function hubPush(options = {}) {
    const hub = requireHub()
    const names = Array.isArray(options.names) && options.names.length > 0 ? options.names : (await listFiles()).map((e) => e.name)
    const pushed = []
    for (const name of names) {
      const loaded = await readConnector(name)
      const existing = await hub.getConnector(name).catch((error) => {
        if (error?.reason === 'not-found') return null
        throw error
      })
      const result = await hub.putConnector(name, loaded.text, {
        revision: options.force === true ? undefined : existing?.revision,
      })
      pushed.push({ name, revision: result.revision, hash: result.hash })
    }
    return { pushed }
  }

  async function hubRuns(options = {}) {
    const hub = requireHub()
    return hub.listRuns({ connector: options.connector, limit: options.limit })
  }

  // -- status --------------------------------------------------------------

  /** Everything a status call needs to answer "is this thing healthy?". */
  async function status() {
    const stored = await store.describe().catch((error) => ({ file: null, error: error?.message ?? String(error) }))
    const hub = hubOptions()
    return {
      pluginDir,
      connectorDir,
      stateDir,
      fileProxy: fileProxyMode === 'hub' ? 'hub' : '',
      hub: hub === null ? null : { url: hub.url, instance: hub.instance, token: hub.token !== '' },
      mirror: mirror !== null ? mirror.status() : disabledMirrorStatus(),
      store: stored,
      connectors: await listConnectors(),
      scheduled: [...timers.keys()],
      // Whether the settings seat can appear at all. It needs a Config schema
      // published through the module namespace, which in turn needs
      // `@deepseek-ai/schemastery` to resolve from this package's real path —
      // false under a `link:` install without that dependency installed. Worth
      // reporting because the symptom (a missing panel) looks like a bug.
      config: { schema: configHasSchema === true },
    }
  }

  return {
    pluginDir,
    connectorDir,
    stateDir,
    fileOf,
    listFiles,
    listConnectors,
    readConnector,
    writeConnector,
    deleteConnector,
    validate,
    scaffold,
    sync,
    syncAll,
    rescheduleAll,
    lastRuns,
    start,
    stop,
    status,
    hubStatus,
    hubPull,
    hubPush,
    hubRuns,
    engine,
    store,
    mirror,
    stringifyConnector,
  }
}
