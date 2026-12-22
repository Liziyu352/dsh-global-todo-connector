/**
 * V2 hub ↔ local todo-store mirror.
 *
 * Deployment this exists for: `fileProxy: 'hub'` makes the hub's file-manager
 * the engine's store (every connector read/write goes through CAS on the hub's
 * central todos.json), while the upstream `dsh-global-todo` plugin keeps its
 * own local `todos.json` (shared schema version 2, `{version, todos, trash}`).
 * Without a mirror those two copies drift apart. This module runs one full
 * bidirectional reconcile per cycle:
 *
 *   1. read the hub document (`readFile`) and the local document (`localStore.read`);
 *   2. merge per todo id — larger `updatedAt` wins, ties go to the hub;
 *   3. write the merged document to the hub via CAS (`putFile`); on
 *      `revision-conflict` re-read everything and re-merge (a bounded number of
 *      attempts, then the error is surfaced — never a silent fallback);
 *   4. write the merged document back into the local file only if it differs,
 *      through `localStore.update` so the upstream plugin's lock is respected.
 *
 * Trash / tombstone rule (mirrors upstream `dsh-global-todo/lib/replica.js`
 * `mergeDocuments`, so the two copies of the schema agree on what a tombstone
 * means):
 *   - Trash entries are identified by `id`; the union keeps the entry with the
 *     larger `at`, and on a tie the hub copy. Unknown fields on an entry are
 *     preserved. Entries with an unusable `at` (missing, NaN, <= 0) are still
 *     kept in `trash` but treated as `at = 0`, so they can never delete a todo
 *     whose `updatedAt` is a real timestamp.
 *   - `todos` drops an id when a trash entry for it exists with
 *     `at >= updatedAt` (the record was deleted at or after its last edit).
 *   - A live todo edited *after* the delete (`updatedAt > at`) survives — this
 *     is how upstream represents undo / re-creation — and the tombstone is kept
 *     in `trash` alongside it (upstream keeps tombstones until the TTL prunes
 *     them; the stale tombstone only matters to older copies, which should not
 *     resurrect).
 *   - Entries without a usable `id` are preserved in the trash union (deduped
 *     by canonical JSON) without taking part in tombstone checks.
 *
 * Tombstone shape from upstream: `{ id, at, by: 'human' | 'agent' }` where `at`
 * is epoch milliseconds.
 *
 * Ordering: merged `todos` keep the local file's order for ids present locally,
 * then hub-only ids in hub order. That is deterministic for a given input pair
 * and keeps the local file stable across cycles.
 *
 * The tie rule for todos (`updatedAt` equal → hub wins) and for trash (`at`
 * equal → hub wins) makes the merge idempotent and single-valued: both sides
 * converge on the same object without needing a clock comparison.
 */

import { createHash } from 'node:crypto'

import { ConnectorError } from './errors.js'
import { normalizeDocument, SCHEMA_VERSION } from './store.js'

/** Default reconcile period; `hub.mirrorIntervalMs` overrides it via the manager. */
export const MIRROR_DEFAULT_INTERVAL_MS = 15000

/** CAS attempts (initial try + 4 retries) before a conflict is bubbled. */
const CAS_ATTEMPTS = 5
/** Backoff before retry attempt 2..5 (ms). */
const RETRY_DELAYS_MS = [50, 150, 300, 600]

function sleep(ms) {
  // Keep the retry timer referenced while a reconcile is awaiting it: an
  // unref'd timer lets Node's event loop drain mid-retry (test runner cancel
  // on Node 22, silent hang in a bare script). Only the periodic interval in
  // start() is unref'd, so an idle plugin does not hold the host process open.
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      const item = value[key]
      if (item !== undefined) out[key] = canonicalValue(item)
    }
    return out
  }
  return value
}

/** Canonical JSON (sorted keys) so two semantically equal docs serialise identically. */
export function canonicalJSON(value) {
  return JSON.stringify(canonicalValue(value))
}

/** Signature of the parts of a document the mirror reconciles (todos + trash). */
function signatureOf(doc) {
  return canonicalJSON({ todos: Array.isArray(doc?.todos) ? doc.todos : [], trash: Array.isArray(doc?.trash) ? doc.trash : [] })
}

function hashSignature(signature) {
  return createHash('sha256').update(signature).digest('hex').slice(0, 16)
}

/** Epoch-ms `at` of a trash entry; unusable values fall back to 0. */
function trashAt(entry) {
  const at = Number(entry?.at)
  return Number.isFinite(at) && at > 0 ? at : 0
}

function normalizeRevision(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/**
 * Merge a local and a hub todo-store document.
 *
 * Pure and deterministic. Never mutates its inputs.
 *
 * @param {{ todos?: object[], trash?: object[] }} localDoc
 * @param {{ todos?: object[], trash?: object[] }} hubDoc
 * @returns {{ version: number, todos: object[], trash: object[] }}
 */
export function mergeDocuments(localDoc, hubDoc) {
  const localTodos = Array.isArray(localDoc?.todos) ? localDoc.todos : []
  const hubTodos = Array.isArray(hubDoc?.todos) ? hubDoc.todos : []
  const localTrash = Array.isArray(localDoc?.trash) ? localDoc.trash : []
  const hubTrash = Array.isArray(hubDoc?.trash) ? hubDoc.trash : []

  // ---- trash: union by id, larger `at` wins, hub wins ties -----------------
  const trashById = new Map()
  const anonymousTrash = []
  const anonymousSignatures = new Set()
  const addTrash = (entry, side) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return
    const id = typeof entry.id === 'string' && entry.id !== '' ? entry.id : null
    if (id === null) {
      const sig = canonicalJSON(entry)
      if (!anonymousSignatures.has(sig)) {
        anonymousSignatures.add(sig)
        anonymousTrash.push(entry)
      }
      return
    }
    const current = trashById.get(id)
    if (current === undefined) {
      trashById.set(id, entry)
      return
    }
    const currentAt = trashAt(current)
    const incomingAt = trashAt(entry)
    // Local was inserted first, so "incoming > current" for local is never true
    // here; a later hub insertion replaces on equal `at` (hub wins ties).
    if (side === 'hub' ? incomingAt >= currentAt : incomingAt > currentAt) trashById.set(id, entry)
  }
  for (const entry of localTrash) addTrash(entry, 'local')
  for (const entry of hubTrash) addTrash(entry, 'hub')
  const trash = [...trashById.values(), ...anonymousTrash].sort((a, b) => {
    const atDiff = trashAt(b) - trashAt(a)
    if (atDiff !== 0) return atDiff
    const idA = typeof a?.id === 'string' ? a.id : ''
    const idB = typeof b?.id === 'string' ? b.id : ''
    if (idA !== idB) return idA < idB ? -1 : 1
    const sigA = canonicalJSON(a)
    const sigB = canonicalJSON(b)
    return sigA < sigB ? -1 : sigA > sigB ? 1 : 0
  })

  // ---- todos: per id, larger updatedAt wins, hub wins ties -----------------
  const localById = new Map()
  for (const todo of localTodos) {
    if (todo === null || typeof todo !== 'object' || Array.isArray(todo)) continue
    if (typeof todo.id !== 'string' || todo.id === '' || localById.has(todo.id)) continue
    localById.set(todo.id, todo)
  }
  const hubById = new Map()
  for (const todo of hubTodos) {
    if (todo === null || typeof todo !== 'object' || Array.isArray(todo)) continue
    if (typeof todo.id !== 'string' || todo.id === '' || hubById.has(todo.id)) continue
    hubById.set(todo.id, todo)
  }
  const mergedById = new Map()
  for (const [id, localTodo] of localById) {
    const hubTodo = hubById.get(id)
    if (hubTodo === undefined) {
      mergedById.set(id, localTodo)
      continue
    }
    const localAt = Number(localTodo.updatedAt) || 0
    const hubAt = Number(hubTodo.updatedAt) || 0
    mergedById.set(id, localAt > hubAt ? localTodo : hubTodo)
  }
  for (const [id, hubTodo] of hubById) {
    if (!localById.has(id)) mergedById.set(id, hubTodo)
  }

  const todos = []
  const emitted = new Set()
  const consider = (id) => {
    if (emitted.has(id)) return
    const todo = mergedById.get(id)
    if (todo === undefined) return
    emitted.add(id)
    const grave = trashById.get(id)
    if (grave !== undefined && trashAt(grave) >= (Number(todo.updatedAt) || 0)) return
    todos.push(todo)
  }
  for (const todo of localTodos) consider(todo?.id)
  for (const todo of hubTodos) consider(todo?.id)

  return { version: SCHEMA_VERSION, todos, trash }
}

/**
 * Salvage a hub `readFile` response into `{ doc, revision }`.
 *
 * The hub may answer flat (`{revision, version, todos, trash, doc}`) or as a
 * bare document; missing fields degrade to an empty schema-2 document, the same
 * tolerant stance as `fileproxy.js`. A hub document from a *newer* schema is
 * refused rather than overwritten.
 */
function salvageHub(raw, name) {
  const wrapper = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const candidate = wrapper.doc !== undefined && wrapper.doc !== null ? wrapper.doc : wrapper
  const rawDoc = candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate) ? candidate : {}
  if (Number.isFinite(rawDoc.version) && rawDoc.version > SCHEMA_VERSION) {
    throw new ConnectorError(
      'store-corrupt',
      `hub 上的 ${name} schema 版本是 ${rawDoc.version}，本插件只认识 ${SCHEMA_VERSION}，拒绝覆盖`,
      { name, version: rawDoc.version },
    )
  }
  return {
    doc: normalizeDocument(rawDoc),
    revision: normalizeRevision(wrapper.revision, 0),
  }
}

/**
 * Create the hub ↔ local todo-store mirror.
 *
 * @param {object} options
 * @param {object} options.localStore a LOCAL `createStore(...)` instance (never the hub proxy)
 * @param {{ readFile: Function, putFile: Function }} options.hubClient
 * @param {{ info?: Function, warn?: Function, error?: Function }} [options.logger]
 * @param {() => number} [options.now]
 * @param {number} [options.intervalMs] positive reconcile period in ms
 * @param {string} [options.name] hub file name, `'todo-store'` by default
 * @returns {{ start: Function, stop: Function, syncOnce: Function, reconcile: Function, status: Function }}
 */
export function createMirror({
  localStore,
  hubClient,
  logger,
  now = () => Date.now(),
  intervalMs = MIRROR_DEFAULT_INTERVAL_MS,
  name = 'todo-store',
} = {}) {
  if (localStore === undefined || localStore === null || typeof localStore.read !== 'function' || typeof localStore.update !== 'function') {
    throw new ConnectorError('invalid-request', 'createMirror 需要一个本地 todo store（read/update）')
  }
  if (hubClient === undefined || hubClient === null || typeof hubClient.readFile !== 'function' || typeof hubClient.putFile !== 'function') {
    throw new ConnectorError('invalid-request', 'createMirror 需要一个带 readFile/putFile 的 hubClient')
  }
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new ConnectorError('invalid-request', `hub.mirrorIntervalMs 必须是正数，收到：${intervalMs}`)
  }

  const state = {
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
  }
  let timer = null
  let inFlight = null
  /** Canonical signature of the local doc as of our last successful cycle. */
  let lastLocalSignature = null

  /** One reconcile attempt: read both sides, merge, CAS-write hub, write local. */
  async function attemptOnce(attempt) {
    const hubView = salvageHub(await hubClient.readFile(name), name)
    const localDoc = await localStore.read()
    const localSig = signatureOf(localDoc)
    const hubSig = signatureOf(hubView.doc)
    const merged = mergeDocuments(localDoc, hubView.doc)
    const mergedSig = signatureOf(merged)
    const localChanged = lastLocalSignature !== null && localSig !== lastLocalSignature
    const hubChanged = state.lastHubRevision !== null && hubView.revision !== state.lastHubRevision

    // Hub first: if the CAS loses, nothing local has been touched yet, so the
    // retry can simply re-read both sides and merge again.
    let revision = hubView.revision
    let hubWritten = false
    if (mergedSig !== hubSig) {
      const result = await hubClient.putFile(
        name,
        { version: SCHEMA_VERSION, todos: merged.todos, trash: merged.trash },
        revision,
      )
      hubWritten = true
      revision = normalizeRevision(result?.revision, revision + 1)
    }

    // Local second: `update` holds the same lock the upstream plugin uses, and
    // the mutator gets a fresh read. If the file changed while we were busy on
    // the hub, do not clobber that edit — signal a retry so it is merged too.
    let localWritten = false
    if (mergedSig !== localSig) {
      let raced = false
      await localStore.update((doc) => {
        if (signatureOf(doc) !== localSig) {
          raced = true
          return { result: false }
        }
        // store.js's update persists `doc.trash` (not an outcome.trash field),
        // so the merged trash must be assigned on the doc object itself.
        doc.trash = merged.trash
        return { next: merged.todos, result: true }
      })
      if (raced) return { retry: true }
      localWritten = true
    }

    return {
      hubRevision: revision,
      mergedSignature: mergedSig,
      hubWritten,
      localWritten,
      localChanged,
      hubChanged,
      summary: {
        attempts: attempt,
        hubWritten,
        localWritten,
        hubRevision: revision,
        todos: merged.todos.length,
        trash: merged.trash.length,
        hubChanged,
        localChanged,
      },
    }
  }

  async function runCycle() {
    state.cycles += 1
    let lastConflict = null
    for (let attempt = 1; attempt <= CAS_ATTEMPTS; attempt += 1) {
      if (attempt > 1) {
        const delay = RETRY_DELAYS_MS[Math.min(attempt - 2, RETRY_DELAYS_MS.length - 1)]
        if (delay > 0) await sleep(delay)
      }
      let outcome
      try {
        outcome = await attemptOnce(attempt)
      } catch (error) {
        if (error?.reason === 'revision-conflict') {
          // Somebody else wrote the hub between our read and our CAS; the next
          // attempt re-reads the hub and re-merges, so their change is kept.
          lastConflict = error
          continue
        }
        state.lastError = error?.message ?? String(error)
        throw error
      }
      if (outcome.retry === true) continue // local file changed mid-cycle
      // Only a fully successful cycle advances the revision/snapshot, so a
      // failed write never suppresses the retry on the next tick.
      state.lastHubRevision = outcome.hubRevision
      state.lastLocalRevision = hashSignature(outcome.mergedSignature)
      lastLocalSignature = outcome.mergedSignature
      state.lastSyncAt = now()
      state.lastError = null
      if (outcome.hubWritten) state.hubWrites += 1
      if (outcome.localWritten) state.localWrites += 1
      if (outcome.hubChanged) state.hubChanges += 1
      if (outcome.localChanged) state.localChanges += 1
      return outcome.summary
    }
    const error =
      lastConflict ??
      new ConnectorError(
        'conflict',
        `todo-store 镜像在 ${CAS_ATTEMPTS} 次尝试内没有收敛（本地文件在同步期间被持续改写）`,
        { attempts: CAS_ATTEMPTS },
      )
    state.lastError = error?.message ?? String(error)
    throw error
  }

  /**
   * Reconcile once. Serialized: a call made while a cycle is in flight returns
   * that same promise instead of starting an overlapping cycle.
   */
  function syncOnce() {
    if (inFlight !== null) return inFlight
    let tracked
    tracked = runCycle().finally(() => {
      if (inFlight === tracked) inFlight = null
    })
    inFlight = tracked
    return tracked
  }

  /**
   * Reconcile immediately, then keep reconciling every `intervalMs`.
   *
   * Awaits the first reconcile before arming the timer (best-effort: a failure
   * is logged and remembered in `status().lastError`, the timer still starts and
   * the promise resolves). The manager awaits this before scheduling any
   * connector sync, so an empty hub does not make the engine think there are no
   * todos. Never throws for sync failures.
   */
  async function start() {
    if (state.started) return
    state.started = true
    try {
      await syncOnce()
    } catch (error) {
      logger?.warn?.(`todo-store 镜像首次同步失败：${error?.message ?? error}`)
    }
    // stop() may have been called while the first reconcile was in flight.
    if (!state.started || timer !== null) return
    timer = setInterval(() => {
      syncOnce().catch((error) => {
        logger?.warn?.(`todo-store 镜像同步失败：${error?.message ?? error}`)
      })
    }, intervalMs)
    timer.unref?.()
  }

  /**
   * Stop the timer. Safe to call twice. Waits (resolves) for an in-flight cycle
   * to settle instead of aborting it, so a half-finished CAS is not abandoned.
   */
  function stop() {
    state.started = false
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
    if (inFlight !== null) return inFlight.then(() => undefined, () => undefined)
    return Promise.resolve()
  }

  function status() {
    return {
      enabled: true,
      name,
      intervalMs,
      started: state.started,
      lastSyncAt: state.lastSyncAt,
      lastError: state.lastError,
      lastHubRevision: state.lastHubRevision,
      lastLocalRevision: state.lastLocalRevision,
      cycles: state.cycles,
      hubWrites: state.hubWrites,
      localWrites: state.localWrites,
      hubChanges: state.hubChanges,
      localChanges: state.localChanges,
    }
  }

  return { start, stop, syncOnce, reconcile: syncOnce, status }
}
