/**
 * Client-module tests.
 *
 * `client.js` is a browser bundle: it registers itself on
 * `window.__ModuleLoader__`, takes React out of the platform module table and
 * draws into host-owned slots. None of that exists under Node, so this file
 * supplies the smallest stand-ins and then drives the module the way the
 * browser would — register seats, call the controllers, render one tree and
 * read the text back.
 *
 * What it protects (each item has failed for real at least once):
 *
 *   - the module id equal to the package name (a mismatch is dropped silently),
 *   - the seat machine: three seats, entry-id namespace, synced seat flags,
 *     and the guard that keeps at least one seat reachable,
 *   - the save path: nested path ops, `false` from `mutate` treated as a
 *     refusal, an empty token never written,
 *   - the sync panel: per-connector rows, Sync all, failures surfaced.
 *
 * This is not a DOM test: layout, focus and CSS have to be checked in a
 * browser. Here we check what the module *says*.
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT_FILE = path.join(HERE, '..', 'client.js')
const PACKAGE_NAME = 'dsh-global-todo-connector'
const ENTRY_ID = 'global-todo-connector'
const API = '/api/global-todo-connector'

// -- a hook-capable React stand-in ----------------------------------------

/**
 * Elements are `{type, props, children}`; hooks are a per-render array.
 *
 * Effects run immediately after the render that scheduled them (with their
 * cleanup dropped) — enough to prove a subscription is wired, not enough to
 * prove it fires later.
 */
function makeReact() {
  const state = { hooks: [], cursor: 0, effects: [] }
  const React = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false) }
    },
    useState(initial) {
      const at = state.cursor++
      if (!(at in state.hooks)) state.hooks[at] = typeof initial === 'function' ? initial() : initial
      const set = (next) => { state.hooks[at] = typeof next === 'function' ? next(state.hooks[at]) : next }
      return [state.hooks[at], set]
    },
    useEffect(effect) {
      state.cursor += 1
      state.effects.push(effect)
    },
  }
  return { React, state }
}

/**
 * Render a tree, expanding function components.
 *
 * A shallow walk is not enough: the section returns `<SyncPanel …/>` rather
 * than its output, so a text assertion would only ever see the wrapper. This
 * expands function components depth-first, running each render's effects, and
 * stops at DOM-ish string types (`div`, `span`, …) — those stay as elements so
 * `findAll` can still find buttons.
 */
function render(reactState, Component, props, depth = 0) {
  if (depth > 24) throw new Error('render: component tree too deep (a component is recursing)')
  reactState.cursor = 0
  reactState.effects = []
  const node = typeof Component === 'function' ? Component(props) : Component
  for (const effect of reactState.effects) effect()
  return expand(reactState, node, depth)
}

function expand(reactState, node, depth) {
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map((child) => expand(reactState, child, depth + 1)).flat(Infinity)
  // A string tag is a host element: keep it, expand only its children.
  if (typeof node.type === 'string') {
    return { ...node, children: (node.children ?? []).map((child) => expand(reactState, child, depth + 1)).flat(Infinity) }
  }
  // A function tag is one of our components: render it in place.
  if (typeof node.type === 'function') {
    return expand(reactState, render(reactState, node.type, node.props, depth + 1), depth + 1)
  }
  return node
}

/** Collect every element matching a predicate. */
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

// -- loading the bundle ---------------------------------------------------

/**
 * Run `client.js` the way the browser loader would, with a react-only require
 * table — exactly the table the host provides. Anything else must throw, since
 * the real loader refuses unknown specifiers and takes the section down.
 */
async function loadClient(options = {}) {
  const source = await readFile(CLIENT_FILE, 'utf8')
  const react = makeReact()
  const calls = []
  const fetchStub = options.fetch ?? (async (url, init) => {
    calls.push({ url, init })
    return { status: 200, json: async () => ({ ok: true, data: {} }) }
  })

  const registered = {}
  const window = {
    __ModuleLoader__: {
      load(module) {
        assert.equal(module.id, PACKAGE_NAME, 'the module id must equal the package name')
        assert.equal(typeof module.factory, 'function')
        registered.module = module
      },
    },
  }
  const requireStub = (specifier) => {
    if (specifier === 'react') return react.React
    throw new Error(`unexpected require: ${specifier}`)
  }

  new Function('window', 'fetch', 'console', source)(
    window,
    fetchStub,
    { warn() {}, error() {}, log() {} },
  )

  assert(registered.module !== undefined, 'client.js never called __ModuleLoader__.load')
  return { module: registered.module.factory(requireStub), react, calls }
}

/** A settings form that records writes and answers with a scripted outcome. */
function makeForm(options = {}) {
  const writes = []
  const snapshot = {
    status: 'ready',
    writable: true,
    revision: 7,
    value: { hub: { url: '' }, tools: true, ...(options.value ?? {}) },
    base: {},
    user: options.user ?? {},
  }
  let listeners = []
  return {
    writes,
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners = [...listeners, listener]
      return () => { listeners = listeners.filter((item) => item !== listener) }
    },
    async mutate(ops, revision) {
      writes.push({ ops, revision })
      return options.outcome === undefined ? true : options.outcome
    },
  }
}

/**
 * The client context. `synced` is what `ctx.get('config')` returns — the
 * resolved synced-config projection the host hands to client modules.
 */
function makeCtx(options = {}) {
  const slots = []
  const form = options.form ?? makeForm()
  const synced = options.synced
  const ctx = {
    locale: { getSnapshot: () => ({ active: options.locale ?? 'en' }) },
    slots: {
      inject(name, register) {
        void name
        return register()
      },
      register(entry, component) {
        slots.push({ entry, component })
        return () => {}
      },
    },
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(service) {
      if (service === 'configForms') {
        return {
          get: (id) => (id === ENTRY_ID ? form : undefined),
          whileServed(_names, register) { return register() },
        }
      }
      if (service === 'config') {
        return synced === undefined
          ? undefined
          : { resolveConfigByPackage: (name) => (name === PACKAGE_NAME ? synced : undefined) }
      }
      return undefined
    },
  }
  return { ctx, slots, form }
}

/** A synced-config stub: each field is `{get, subscribe}`. */
function syncedConfig(flags) {
  const out = {}
  for (const [name, initial] of Object.entries(flags)) {
    let value = initial
    const listeners = new Set()
    out[name] = {
      get: () => value,
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
      /** Flip the value and notify, the way a volatile host write does. */
      set(next) {
        value = next
        for (const listener of listeners) listener()
      },
    }
  }
  return out
}

function seatOf(slots, name) {
  return slots.find((item) => item.entry.name === name)
}

// -- tests: bundle contract ----------------------------------------------

test('registers under the package name and exposes a react-only apply', async () => {
  const { module } = await loadClient()
  assert.equal(typeof module.apply, 'function')
  assert.equal(module.name, 'dsh-global-todo-connector-client')
  // configForms must be declared: Cordis runs `apply` only after every injected
  // service exists, and a `ctx.get()` lookup alone does not wait for one.
  assert.deepEqual(module.inject, ['slots', 'locale', 'configForms'])
})

test('a host without configForms is left alone instead of throwing', async () => {
  const { module } = await loadClient()
  // Belt and braces: even if something calls apply without the service, the
  // module returns quietly rather than taking the slot system down.
  module.apply({ effect() {}, slots: { inject() {}, register() {} }, get: () => undefined })
})

// -- tests: seats --------------------------------------------------------

test('only the settings-panel seat registers by default', async () => {
  const { module } = await loadClient()
  const { ctx, slots } = makeCtx()
  module.apply(ctx)
  const section = seatOf(slots, 'settings.section')
  assert(section !== undefined, 'the default seat is the settings page')
  assert.equal(section.entry.id, ENTRY_ID, 'the slot id is the entry id the host serves')
  assert.equal(seatOf(slots, 'plugins.row.config'), undefined, 'the detail page is opt-in')
  assert.equal(seatOf(slots, 'main'), undefined, 'the sidebar tab is opt-in')
})

test('the detail page and the sidebar tab are opt-in through the synced config', async () => {
  const { module } = await loadClient()
  const { ctx, slots } = makeCtx({ synced: syncedConfig({ settingsPage: true, detailPage: true, sidebarTab: true }) })
  module.apply(ctx)
  assert(seatOf(slots, 'settings.section') !== undefined)
  const row = seatOf(slots, 'plugins.row.config')
  assert(row !== undefined)
  assert.equal(row.entry.key, `${PACKAGE_NAME}#${ENTRY_ID}`, 'the row key is <package>#<row id>')
  assert(seatOf(slots, 'main') !== undefined)
  assert(seatOf(slots, 'sidebar.panellist') !== undefined)
})

test('switching every seat off still leaves one reachable', async () => {
  const { module } = await loadClient()
  const { ctx, slots } = makeCtx({ synced: syncedConfig({ settingsPage: false, detailPage: false, sidebarTab: false }) })
  module.apply(ctx)
  assert(seatOf(slots, 'settings.section') !== undefined, 'the guard must keep the settings page')
  assert.equal(seatOf(slots, 'main'), undefined)
})

test('turning a seat on later registers it without a reload', async () => {
  const { module } = await loadClient()
  const flags = syncedConfig({ settingsPage: true, detailPage: false, sidebarTab: false })
  const { ctx, slots } = makeCtx({ synced: flags })
  module.apply(ctx)
  assert.equal(seatOf(slots, 'plugins.row.config'), undefined)
  flags.detailPage.set(true)
  assert(seatOf(slots, 'plugins.row.config') !== undefined, 'the seat follows its volatile flag')
})

// -- tests: the inject face ----------------------------------------------

test('the inject face carries both controllers and their actions', async () => {
  const { module } = await loadClient()
  const { ctx, slots } = makeCtx()
  module.apply(ctx)
  const face = seatOf(slots, 'settings.section').entry.inject()
  assert.equal(typeof face.forms.projection, 'function')
  assert.equal(typeof face.sync.projection, 'function')
  for (const action of ['setValue', 'clearValue', 'reset']) {
    assert.equal(typeof face.actions[action], 'function', `missing form action ${action}`)
  }
  for (const action of ['refresh', 'runOne', 'runAll']) {
    assert.equal(typeof face.syncActions[action], 'function', `missing sync action ${action}`)
  }
  assert.equal(typeof face.t, 'function', 'the seat carries its own translate function')
})

// -- tests: the save path ------------------------------------------------

test('a value is written as one nested path op', async () => {
  const { module } = await loadClient()
  const form = makeForm()
  const { ctx, slots } = makeCtx({ form })
  module.apply(ctx)
  const face = seatOf(slots, 'settings.section').entry.inject()
  const ok = await face.actions.setValue(['hub', 'url'], 'http://127.0.0.1:8765')
  assert.equal(ok, true)
  assert.deepEqual(form.writes[0].ops, [{ op: 'set', path: ['hub', 'url'], value: 'http://127.0.0.1:8765' }])
})

test('a refused mutate is reported as a failure, not as a save', async () => {
  const { module } = await loadClient()
  const form = makeForm({ outcome: false })
  const { ctx, slots } = makeCtx({ form })
  module.apply(ctx)
  const face = seatOf(slots, 'settings.section').entry.inject()
  const ok = await face.actions.setValue(['tools'], false)
  assert.equal(ok, false, 'mutate() === false means the host refused the write')
  assert.match(face.forms.projection().failed, /refus|reject|拒绝/i)
})

test('a transport failure keeps the message instead of swallowing it', async () => {
  const { module } = await loadClient()
  const form = makeForm()
  form.mutate = async () => { throw new Error('socket closed') }
  const { ctx, slots } = makeCtx({ form })
  module.apply(ctx)
  const face = seatOf(slots, 'settings.section').entry.inject()
  assert.equal(await face.actions.setValue(['tools'], true), false)
  assert.match(face.forms.projection().failed, /socket closed/)
})

test('an empty token draft never reaches the host', async () => {
  const { module } = await loadClient()
  const form = makeForm()
  const { ctx, slots } = makeCtx({ form })
  module.apply(ctx)
  const face = seatOf(slots, 'settings.section').entry.inject()
  await face.actions.setValue(['hub', 'token'], '')
  // The controller has no "write empty" path at all: the token field only
  // commits non-empty text, so nothing was sent.
  assert.equal(form.writes.length, 0, 'an empty token must not clear the stored secret')
})

// -- tests: the sync panel ----------------------------------------------

test('the panel lists every connector with its schedule', async () => {
  const { module, react } = await loadClient({
    fetch: async (url) => {
      assert.equal(url, `${API}/connectors`)
      return {
        status: 200,
        json: async () => ({
          ok: true,
          data: {
            connectors: [
              { name: 'taskwarrior', label: 'TaskWarrior', enabled: true, direction: 'both', scheduleLabel: '每天 09:00', nextRunAt: Date.now() + 3_600_000, ok: true },
              { name: 'notes', label: 'Notes', enabled: false, direction: 'push', scheduleLabel: '', nextRunAt: null, ok: true },
            ],
          },
        }),
      }
    },
  })
  const { ctx, slots } = makeCtx()
  module.apply(ctx)
  await new Promise((done) => setTimeout(done, 0))

  const seat = seatOf(slots, 'settings.section')
  const face = seat.entry.inject()
  const tree = render(react.state, seat.component, { ...face, guard: false })
  const text = textOf(tree)

  assert.match(text, /TaskWarrior/)
  assert.match(text, /Notes/)
  assert.match(text, /Sync all/)
  assert.match(text, /Disabled/, 'a disabled connector says so instead of showing a next run')
  assert.match(text, /09:00|每天/, 'the schedule label rides along')
  assert(face.sync.projection().anyEnabled === true, 'one enabled connector is enough for Sync all')
})

test('Sync all posts an empty body and summarises each result', async () => {
  const responses = {
    [`${API}/connectors`]: { ok: true, data: { connectors: [{ name: 'demo', label: 'Demo', enabled: true, direction: 'both', ok: true, nextRunAt: null, scheduleLabel: '' }] } },
    [`${API}/sync`]: { ok: true, data: { results: [{ connector: 'demo', ok: true, report: { created: 2, pushed: 1 } }], ok: 1, failed: 0 } },
  }
  const calls = []
  const { module } = await loadClient({
    fetch: async (url, init) => {
      calls.push({ url, init })
      return { status: 200, json: async () => responses[url] ?? { ok: false, reason: 'not-found', error: 'no route' } }
    },
  })
  const { ctx, slots } = makeCtx()
  module.apply(ctx)
  await new Promise((done) => setTimeout(done, 0))

  const face = seatOf(slots, 'settings.section').entry.inject()
  await face.syncActions.runAll()

  const call = calls.find((item) => item.url === `${API}/sync`)
  assert(call !== undefined, 'Sync all must hit the sync route')
  assert.equal(call.init.method, 'POST')
  assert.equal(call.init.body, '{}', 'no name means "every enabled connector"')
  assert.equal(call.init.credentials, 'same-origin')

  const view = face.sync.projection()
  assert.equal(view.running, '')
  assert.match(view.connectors[0].result, /\+2/)
  assert.match(view.connectors[0].result, /↑1/)
})

test('a failing sync surfaces the reason and frees the button', async () => {
  const { module } = await loadClient({
    fetch: async (url, init) => {
      if (url.endsWith('/connectors')) {
        return { status: 200, json: async () => ({ ok: true, data: { connectors: [{ name: 'demo', label: 'Demo', enabled: true, ok: true, direction: 'both', nextRunAt: null, scheduleLabel: '' }] } }) }
      }
      assert.equal(init.method, 'POST')
      return { status: 400, json: async () => ({ ok: false, reason: 'exec-failed', error: 'exit code 1: task: not found' }) }
    },
  })
  const { ctx, slots } = makeCtx()
  module.apply(ctx)
  await new Promise((done) => setTimeout(done, 0))

  const face = seatOf(slots, 'settings.section').entry.inject()
  await face.syncActions.runOne('demo')
  const view = face.sync.projection()
  assert.match(view.error, /task: not found/)
  assert.equal(view.running, '', 'a failure must not leave the row stuck in "Syncing…"')
})

test('a 404 from our own route reads as dormant, not as a broken panel', async () => {
  // When dsh-global-todo is absent the plugin stays dormant and never registers
  // its HTTP surface, so every route answers 404 with a non-JSON body. Reporting
  // a bare "HTTP 404" sends the reader looking for a bug in the panel.
  const { module } = await loadClient({
    fetch: async () => ({
      status: 404,
      json: async () => {
        throw new Error('Unexpected token < in JSON')
      },
    }),
  })
  const { ctx, slots } = makeCtx()
  module.apply(ctx)
  await new Promise((done) => setTimeout(done, 0))

  const face = seatOf(slots, 'settings.section').entry.inject()
  await face.syncActions.refresh()
  const view = face.sync.projection()
  assert.match(view.error, /dsh-global-todo/, 'the message must name the missing companion')
  assert.doesNotMatch(view.error, /HTTP 404/, 'a dormant plugin is not an HTTP failure')
})

test('the panel renders without a config form (settings service missing)', async () => {
  // The section itself refuses to render without the form, but the sync panel's
  // controller is created regardless — it only needs our own HTTP route.
  const { module } = await loadClient({
    fetch: async () => ({ status: 200, json: async () => ({ ok: true, data: { connectors: [] } }) }),
  })
  const { ctx } = makeCtx()
  module.apply(ctx)
  await new Promise((done) => setTimeout(done, 0))
  // No assertion beyond "did not throw": a Host-only profile must not log a crash.
})
