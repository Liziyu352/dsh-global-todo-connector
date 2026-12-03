/**
 * Client-module tests.
 *
 * `client.js` is a browser bundle: it talks to `window.__ModuleLoader__`, pulls
 * React and the design-system primitives out of the platform module table, and
 * draws into slots it does not own. None of that exists under Node, so this
 * file supplies the smallest possible stand-ins and then exercises the module
 * the way the browser would — register seats, drive the actions, render the
 * tree and read it back.
 *
 * What it is actually protecting:
 *
 *   - the seat machine (three seats, opt-in flags, defaults),
 *   - the config form's save path (nested path ops, token never written empty),
 *   - the sync panel (per-connector rows, Sync all, results recorded).
 *
 * It is not a DOM test. Anything that depends on real layout, focus or CSS has
 * to be checked in the browser; this checks what the module *says*, not how it
 * looks.
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT_FILE = path.join(HERE, '..', 'client.js')

// -- stubs -----------------------------------------------------------------

/** A React stand-in: elements are plain objects, hooks read a scripted value. */
function makeReact() {
  const React = {
    /** Elements are `{type, props, children}` so the walker can read text back. */
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false) }
    },
    /** `useState` is scripted per render pass; the harness sets `nextState`. */
    useState(initial) {
      const value = React.__nextState === undefined ? initial : React.__nextState
      React.__nextState = undefined
      return [value, (update) => { React.__lastSetter = update }]
    },
    __nextState: undefined,
    __lastSetter: null,
  }
  return React
}

/** `createSnapshotStore`: the same tiny store the client uses, without the real package. */
function makeStore() {
  return function createSnapshotStore(initial) {
    let state = initial
    const listeners = new Set()
    return {
      getSnapshot: () => state,
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      update(mutate) {
        const next = { ...state }
        mutate(next)
        state = next
        for (const listener of listeners) listener()
      },
    }
  }
}

/** SettingsForm / SettingsValueField stand-ins that render their label and text. */
function makePrimitives() {
  const SettingsForm = function SettingsForm() { return null }
  const SettingsValueField = function SettingsValueField() { return null }
  return { SettingsForm, SettingsValueField }
}

/**
 * Load `client.js` the way the browser loader would.
 *
 * The file is an IIFE that registers itself on `window.__ModuleLoader__`; this
 * runs it with a stub `window`, then hands back the factory's module.
 *
 * @param {{ fetch?: Function }} [options]
 */
async function loadClient(options = {}) {
  const source = await readFile(CLIENT_FILE, 'utf8')
  const React = makeReact()
  const primitives = makePrimitives()
  const createSnapshotStore = makeStore()
  const calls = []

  const fetchStub = options.fetch ?? (async (url, init) => {
    calls.push({ url, init })
    return { status: 200, json: async () => ({ ok: true, data: {} }) }
  })

  const registered = {}
  const window = {
    __ModuleLoader__: {
      load(module) {
        assert.equal(module.id, 'dsh-global-todo-connector', 'the module id must match the package name')
        assert.equal(typeof module.factory, 'function')
        registered.module = module
      },
    },
  }
  const requireStub = (specifier) => {
    switch (specifier) {
      case 'react': return React
      case '@deepseek-ai/dsh-client-ui-primitives': return primitives
      case '@deepseek-ai/dsh-client-store': return { createSnapshotStore }
      default: throw new Error(`missed the module table: ${specifier}`)
    }
  }

  // A function body is enough: the file uses no top-level import/export.
  const run = new Function('window', 'fetch', 'console', source)
  run(window, fetchStub, { warn() {}, error() {}, log() {} })

  assert(registered.module !== undefined, 'client.js did not register a module')
  const module = registered.module.factory(requireStub)
  return { module, React, fetchStub, calls }
}

/** Collect every element of a given type in a rendered tree. */
function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, predicate, out)
  return out
}

/** All text under a node, flattened. */
function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  return (node.children ?? []).map(textOf).join(' ')
}

/** An effect context: registers are collected, disposers are remembered. */
function makeEffectCtx() {
  const slots = []
  const locales = {}
  const disposers = []
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      else if (Array.isArray(dispose)) for (const item of dispose) disposers.push(item)
      return dispose
    },
    locale: {
      register(ns, dictionaries) { locales[ns] = dictionaries },
      bind(ns) {
        return (key) => locales[ns]?.zh?.[key] ?? key
      },
    },
    slots: {
      inject(name, register) { return register() },
      register(entry, component) {
        slots.push({ entry, component })
        return () => {}
      },
    },
    configForms: {
      get() {
        return {
          getSnapshot: () => ({ status: 'ready', writable: true, revision: 3, value: {}, base: {}, user: {} }),
          subscribe: () => () => {},
          mutate: async () => true,
        }
      },
      whileServed(_names, register) { return register() },
    },
  }
  return { ctx, slots, locales, disposers }
}

/** The module's own `apply` signature: (ctx, config). */
async function applyClient(config = {}) {
  const { module, React, fetchStub, calls } = await loadClient()
  const { ctx, slots, locales } = makeEffectCtx()
  module.apply(ctx, config)
  return { module, ctx, slots, locales, React, fetchStub, calls }
}

/** Pull one seat's registered entry + component out of the collected slots. */
function seatOf(slots, name) {
  return slots.find((item) => item.entry.name === name)
}

/** The inject face a seat hands to its component. */
function faceOf(seat) {
  assert.equal(typeof seat.entry.inject, 'function', 'a seat must hand its component an inject face')
  return seat.entry.inject()
}

// -- tests -----------------------------------------------------------------

test('registers with the platform module table and exposes apply', async () => {
  const { module } = await loadClient()
  assert.equal(typeof module.apply, 'function')
  assert.equal(module.name, 'dsh-global-todo-connector')
})

test('only the settings-panel seat is on by default', async () => {
  const { slots } = await applyClient({})
  assert.equal(seatOf(slots, 'settings.general.item') !== undefined, true, 'the default seat must register')
  assert.equal(seatOf(slots, 'main'), undefined, 'the sidebar tab is opt-in')
  assert.equal(seatOf(slots, 'plugins.row.config'), undefined, 'the detail page is opt-in')
})

test('each seat flag switches its seat on and off', async () => {
  const { slots } = await applyClient({ settingsPage: false, detailPage: true, sidebarTab: true })
  assert.equal(seatOf(slots, 'settings.general.item'), undefined)
  assert.equal(seatOf(slots, 'plugins.row.config') !== undefined, true)
  assert.equal(seatOf(slots, 'settings.section') !== undefined, true)
  assert.equal(seatOf(slots, 'main') !== undefined, true)
  assert.equal(seatOf(slots, 'sidebar.panellist') !== undefined, true)
})

test('the inject face carries both hooks and both action sets', async () => {
  const { slots } = await applyClient({})
  const face = faceOf(seatOf(slots, 'settings.general.item'))
  assert.equal(typeof face.hooks.connectorSettings.getSnapshot, 'function')
  assert.equal(typeof face.hooks.connectorSync.getSnapshot, 'function')
  for (const action of ['edit', 'resetField', 'editToken', 'save', 'discard', 'refresh', 'runOne', 'runAll']) {
    assert.equal(typeof face[action], 'function', `missing action ${action}`)
  }
})

test('the sync panel lists connectors with their next run and a Sync all button', async () => {
  const { module, React } = await loadClient()
  const { ctx, slots } = makeEffectCtx()
  // The sync controller fetches the connector list on apply; answer it.
  const fetchStub = async (url) => {
    assert.equal(url, '/api/global-todo-connector/connectors')
    return {
      status: 200,
      json: async () => ({
        ok: true,
        data: {
          connectors: [
            { name: 'taskwarrior', label: 'TaskWarrior', enabled: true, direction: 'both', scheduleLabel: '每天 09:00', nextRunAt: Date.now() + 3_600_000, ok: true },
            { name: 'notes', label: '本地笔记', enabled: false, direction: 'push', scheduleLabel: '', nextRunAt: null, ok: true },
          ],
        },
      }),
    }
  }
  const source = await readFile(CLIENT_FILE, 'utf8')
  const requireStub = (specifier) => {
    switch (specifier) {
      case 'react': return React
      case '@deepseek-ai/dsh-client-ui-primitives': return makePrimitives()
      case '@deepseek-ai/dsh-client-store': return { createSnapshotStore: makeStore() }
      default: throw new Error(`missed the module table: ${specifier}`)
    }
  }
  let registered
  new Function('window', 'fetch', 'console', source)(
    { __ModuleLoader__: { load: (m) => { registered = m } } },
    fetchStub,
    { warn() {}, error() {}, log() {} },
  )
  module.apply === undefined ? null : null
  const client = registered.factory(requireStub)
  client.apply(ctx, {})
  // Let the controller's initial refresh settle.
  await new Promise((resolve) => setTimeout(resolve, 0))

  const seat = slots.find((item) => item.entry.name === 'settings.general.item')
  const face = seat.entry.inject()
  const view = face.hooks.connectorSync.getSnapshot()
  assert.equal(view.connectors.length, 2)
  assert.equal(view.connectors[0].label, 'TaskWarrior')
  assert.equal(view.anyEnabled, true, 'the disabled connector must not enable Sync all')

  // Render the expanded row: the harness forces useState(true) so the body shows.
  React.__nextState = true
  const tree = seat.component({ ...face, useConnectorSettings: (selector) => face.hooks.connectorSettings.getSnapshot(), useConnectorSync: (selector) => face.hooks.connectorSync.getSnapshot() })
  const text = textOf(tree)
  assert.match(text, /TaskWarrior/)
  assert.match(text, /本地笔记/)
  assert.match(text, /全部同步/)
  assert.match(text, /已停用/, 'a disabled connector says so instead of showing a bogus next run')

  const buttons = findAll(tree, (node) => node.type === 'button')
  assert(buttons.length >= 2, 'one button per connector plus Sync all')
})

test('runAll posts to /sync and records each result', async () => {
  const { module, React, calls } = await loadClient()
  const { ctx, slots } = makeEffectCtx()
  const responses = {
    '/api/global-todo-connector/connectors': { ok: true, data: { connectors: [{ name: 'demo', label: 'Demo', enabled: true, direction: 'both', ok: true, nextRunAt: null, scheduleLabel: '' }] } },
    '/api/global-todo-connector/sync': { ok: true, data: { results: [{ connector: 'demo', ok: true, report: { created: 2, pushed: 1 } }], ok: 1, failed: 0 } },
  }
  const fetchStub = async (url, init) => {
    calls.push({ url, init })
    return { status: 200, json: async () => responses[url] ?? { ok: false, reason: 'not-found', error: 'no route' } }
  }
  const source = await readFile(CLIENT_FILE, 'utf8')
  const requireStub = (specifier) => {
    switch (specifier) {
      case 'react': return React
      case '@deepseek-ai/dsh-client-ui-primitives': return makePrimitives()
      case '@deepseek-ai/dsh-client-store': return { createSnapshotStore: makeStore() }
      default: throw new Error(`missed the module table: ${specifier}`)
    }
  }
  let registered
  new Function('window', 'fetch', 'console', source)(
    { __ModuleLoader__: { load: (m) => { registered = m } } },
    fetchStub,
    { warn() {}, error() {}, log() {} },
  )
  const client = registered.factory(requireStub)
  client.apply(ctx, {})
  await new Promise((resolve) => setTimeout(resolve, 0))

  const seat = slots.find((item) => item.entry.name === 'settings.general.item')
  const face = seat.entry.inject()
  await face.runAll()

  const syncCall = calls.find((call) => call.url === '/api/global-todo-connector/sync')
  assert(syncCall !== undefined, 'runAll must hit the sync route')
  assert.equal(syncCall.init.method, 'POST')
  assert.equal(syncCall.init.body, '{}', 'no name means "everything enabled"')

  const view = face.hooks.connectorSync.getSnapshot()
  assert.equal(view.running, '')
  assert.match(view.connectors[0].result, /\+2/, 'the run report is summarised on the row')
  assert.match(view.connectors[0].result, /↑1/)
})

test('a failing sync surfaces the reason instead of pretending it worked', async () => {
  const { module, React } = await loadClient()
  const { ctx, slots } = makeEffectCtx()
  const fetchStub = async (url) => {
    if (url.endsWith('/connectors')) {
      return { status: 200, json: async () => ({ ok: true, data: { connectors: [{ name: 'demo', label: 'Demo', enabled: true, ok: true, direction: 'both', nextRunAt: null, scheduleLabel: '' }] } }) }
    }
    return { status: 400, json: async () => ({ ok: false, reason: 'exec-failed', error: '命令退出码 1：task: not found' }) }
  }
  const source = await readFile(CLIENT_FILE, 'utf8')
  const requireStub = (specifier) => {
    switch (specifier) {
      case 'react': return React
      case '@deepseek-ai/dsh-client-ui-primitives': return makePrimitives()
      case '@deepseek-ai/dsh-client-store': return { createSnapshotStore: makeStore() }
      default: throw new Error(`missed the module table: ${specifier}`)
    }
  }
  let registered
  new Function('window', 'fetch', 'console', source)(
    { __ModuleLoader__: { load: (m) => { registered = m } } },
    fetchStub,
    { warn() {}, error() {}, log() {} },
  )
  const client = registered.factory(requireStub)
  client.apply(ctx, {})
  await new Promise((resolve) => setTimeout(resolve, 0))

  const face = slots.find((item) => item.entry.name === 'settings.general.item').entry.inject()
  await face.runOne('demo')
  const view = face.hooks.connectorSync.getSnapshot()
  assert.match(view.error, /task: not found/)
  assert.equal(view.running, '', 'a failure must not leave the button stuck in "syncing"')
})

test('saving writes nested path ops and never writes an empty token', async () => {
  const { module, React } = await loadClient()
  const ops = []
  const { ctx, slots } = makeEffectCtx()
  // A settings form that records what the controller asks it to write.
  ctx.configForms.get = () => ({
    getSnapshot: () => ({
      status: 'ready',
      writable: true,
      revision: 7,
      value: { hub: { url: '' }, tools: true },
      base: {},
      user: {},
    }),
    subscribe: () => () => {},
    mutate: async (written, revision) => {
      ops.push({ written, revision })
      return true
    },
  })
  const source = await readFile(CLIENT_FILE, 'utf8')
  const requireStub = (specifier) => {
    switch (specifier) {
      case 'react': return React
      case '@deepseek-ai/dsh-client-ui-primitives': return makePrimitives()
      case '@deepseek-ai/dsh-client-store': return { createSnapshotStore: makeStore() }
      default: throw new Error(`missed the module table: ${specifier}`)
    }
  }
  let registered
  new Function('window', 'fetch', 'console', source)(
    { __ModuleLoader__: { load: (m) => { registered = m } } },
    async () => ({ status: 200, json: async () => ({ ok: true, data: { connectors: [] } }) }),
    { warn() {}, error() {}, log() {} },
  )
  const client = registered.factory(requireStub)
  client.apply(ctx, {})
  await new Promise((resolve) => setTimeout(resolve, 0))

  const face = slots.find((item) => item.entry.name === 'settings.general.item').entry.inject()
  face.edit({ path: ['hub', 'url'] }, 'http://127.0.0.1:8765')
  face.edit({ path: ['tools'] }, 'false')
  await face.save()

  assert.equal(ops.length, 1, 'one mutate for the whole form')
  assert.equal(ops[0].revision, 7, 'the save must pin the revision it read')
  const written = ops[0].written
  assert.equal(written.some((op) => op.path.join('.') === 'hub.url' && op.value === 'http://127.0.0.1:8765'), true)
  assert.equal(written.some((op) => op.path.join('.') === 'tools' && op.value === false), true)
  assert.equal(written.some((op) => op.path.join('.') === 'hub.token'), false, 'an untouched token must never be written')
})

test('boolean and number drafts are validated before they are sent', async () => {
  const { module, React } = await loadClient()
  const ops = []
  const { ctx, slots } = makeEffectCtx()
  ctx.configForms.get = () => ({
    getSnapshot: () => ({ status: 'ready', writable: true, revision: 1, value: {}, base: {}, user: {} }),
    subscribe: () => () => {},
    mutate: async (written, revision) => { ops.push({ written, revision }); return true },
  })
  const source = await readFile(CLIENT_FILE, 'utf8')
  const requireStub = (specifier) => {
    switch (specifier) {
      case 'react': return React
      case '@deepseek-ai/dsh-client-ui-primitives': return makePrimitives()
      case '@deepseek-ai/dsh-client-store': return { createSnapshotStore: makeStore() }
      default: throw new Error(`missed the module table: ${specifier}`)
    }
  }
  let registered
  new Function('window', 'fetch', 'console', source)(
    { __ModuleLoader__: { load: (m) => { registered = m } } },
    async () => ({ status: 200, json: async () => ({ ok: true, data: { connectors: [] } }) }),
    { warn() {}, error() {}, log() {} },
  )
  const client = registered.factory(requireStub)
  client.apply(ctx, {})
  await new Promise((resolve) => setTimeout(resolve, 0))

  const face = slots.find((item) => item.entry.name === 'settings.general.item').entry.inject()
  face.edit({ path: ['schedule'] }, 'maybe')
  const view = face.hooks.connectorSettings.getSnapshot()
  assert.equal(view.invalid, true, 'an unparseable boolean invalidates the form')
  await face.save()
  assert.equal(ops.length, 0, 'an invalid form must not save anything')

  face.edit({ path: ['schedule'] }, 'false')
  face.edit({ path: ['hub', 'timeoutMs'] }, '9000')
  await face.save()
  assert.equal(ops.length, 1)
  assert.equal(ops[0].written.some((op) => op.path.join('.') === 'hub.timeoutMs' && op.value === 9000), true)
})
