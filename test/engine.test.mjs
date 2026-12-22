import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { parseConnector } from '../lib/connector.js'
import { buildPushPayload, createEngine, loadState, mapRemote, saveState } from '../lib/engine.js'
import { createStore, createTodoRecord } from '../lib/store.js'

/** Make a throwaway workspace: a todos.json plus a state directory. */
async function workspace(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'gtc-engine-'))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  const file = path.join(dir, 'todos.json')
  const stateDir = path.join(dir, 'state')
  const store = createStore({ file })
  /** Write `payload` as the fake downstream's output and return its connector. */
  async function remote(payload) {
    const target = path.join(dir, `remote-${Math.random().toString(36).slice(2)}.json`)
    await writeFile(target, JSON.stringify(payload), 'utf8')
    return fileConnector(target)
  }
  return { dir, file, stateDir, store, remote }
}

/**
 * A connector whose pull prints a JSON document.
 *
 * The payload goes into a file rather than into the command line so the YAML
 * stays readable and the shell never has to survive nested quoting.
 */
function fileConnector(file) {
  return parseConnector(
    `
version: 1
connector:
  name: demo
  enabled: true
  direction: pull
client:
  name: demo
  executor:
    kind: cmd
    pull:
      run: cat ${file}
      parse: json
`,
    { source: 'test' },
  )
}

/** A connector whose push writes its stdin to a file we can read back. */
function captureConnector(outFile, { direction = 'both', extra = '', pushScope = '' } = {}) {
  const text = `
version: 1
connector:
  name: demo
  enabled: true
  direction: ${direction}
${pushScope ? `  pushScope: ${pushScope}\n` : ''}client:
  name: demo
  executor:
    kind: cmd
    pull:
      run: "printf '[]'"
      parse: json
    push:
      run: "cat > ${outFile}"
      stdin: batch
${extra}`
  return parseConnector(text, { source: 'test' })
}

const RECORD = (overrides = {}) => ({
  id: 'r1',
  title: 'from remote',
  description: '',
  status: 'todo',
  priority: 'p1',
  updatedAt: 1000,
  ...overrides,
})

test('mapRemote reads dotted paths and normalizes the vocabulary', () => {
  const connector = parseConnector(
    `
version: 1
connector: { name: demo }
client:
  name: demo
  executor:
    kind: cmd
    pull: { run: echo }
mapping:
  pull:
    id: uuid
    title: fields.summary
    status:
      path: state
      map: { TODO: open, DONE: done }
    priority:
      path: fields.priority
      map: { P1: urgent, P4: low }
    tags: labels
    dueAt: when
`,
    { source: 'test' },
  )
  const mapped = mapRemote(
    {
      uuid: 'abc',
      fields: { summary: '  hello  ', priority: 'p1' },
      state: 'TODO',
      labels: ['one', 'Two', 'one', ''],
      when: '2026-01-02T00:00:00.000Z',
    },
    connector,
  )
  assert.equal(mapped.remoteId, 'abc')
  assert.equal(mapped.fields.title, 'hello')
  assert.equal(mapped.fields.status, 'open')
  assert.equal(mapped.fields.priority, 'urgent')
  assert.deepEqual(mapped.fields.tags, ['one', 'Two'])
  assert.equal(mapped.fields.dueAt, '2026-01-02T00:00:00.000Z')
})

test('mapRemote leaves unsent fields undefined so patches do not erase them', () => {
  const connector = parseConnector(
    `
version: 1
connector: { name: demo }
client:
  name: demo
  executor:
    kind: cmd
    pull: { run: echo }
`,
    { source: 'test' },
  )
  const mapped = mapRemote({ id: 'abc', title: 'only a title' }, connector)
  assert.equal(mapped.fields.description, undefined)
  assert.equal(mapped.fields.dueAt, undefined)
  assert.equal(mapped.fields.status, undefined)
  assert.equal(mapped.fields.priority, undefined)
  assert.equal(mapped.fields.tags, undefined)
})

test('mapRemote rejects a record with no remote id', () => {
  const connector = parseConnector(
    `
version: 1
connector: { name: demo }
client:
  name: demo
  executor:
    kind: cmd
    pull: { run: echo }
`,
    { source: 'test' },
  )
  assert.throws(() => mapRemote({ title: 'no id' }, connector), (error) => error.reason === 'invalid-remote')
})

test('state files round-trip and forget records without a remoteId', async (t) => {
  const { dir } = await workspace(t)
  const file = path.join(dir, 'state.json')
  await saveState(file, {
    version: 1,
    links: {
      't-1': { remoteId: 'r1', localUpdatedAt: 1, remoteUpdatedAt: 2, localStatus: 'open', remoteStatus: 'open', lastSyncedAt: 3 },
      't-2': { localUpdatedAt: 1 },
      't-3': null,
    },
    lastRun: 5,
    lastResult: { at: 5, created: 1 },
  })
  const state = await loadState(file)
  assert.deepEqual(Object.keys(state.links), ['t-1'])
  assert.equal(state.links['t-1'].remoteId, 'r1')
  assert.equal(state.lastRun, 5)
})

test('a corrupt state file degrades to an empty state instead of failing the sync', async (t) => {
  const { dir } = await workspace(t)
  const file = path.join(dir, 'state.json')
  await writeFile(file, '{ nope', 'utf8')
  const warnings = []
  const state = await loadState(file, { warn: (message) => warnings.push(message) })
  assert.deepEqual(state.links, {})
  assert.equal(warnings.length, 1)
  // The warning is the only signal: silently rebuilding state can mis-pair
  // records if the recovery-by-title path is used.
  assert.match(warnings[0], /状态/)
})

test('pull creates todos, and a second pull is a no-op', async (t) => {
  const { stateDir, store, remote } = await workspace(t)
  const engine = createEngine({ store, stateDir, now: () => 1000 })
  const connector = await remote([RECORD()])

  const first = await engine.pull(connector)
  assert.equal(first.created.length, 1)
  assert.equal(first.updated.length, 0)

  const todos = await store.all()
  assert.equal(todos.length, 1)
  assert.equal(todos[0].title, 'from remote')
  assert.equal(todos[0].status, 'open')
  assert.equal(todos[0].priority, 'high')
  assert.deepEqual(todos[0].tags, ['client:demo'])
  assert.equal(todos[0].createdBy, 'agent')
  assert.equal(todos[0].captureSource, 'connector')

  const second = await engine.pull(connector)
  assert.equal(second.created.length, 0)
  assert.equal(second.updated.length, 0)
  assert.equal((await store.all()).length, 1)
})

test('pull applies changes from the remote side', async (t) => {
  const { stateDir, store, remote } = await workspace(t)
  let clock = 1000
  const engine = createEngine({ store, stateDir, now: () => clock })

  await engine.pull(await remote([RECORD()]))
  clock = 2000
  const report = await engine.pull(await remote([RECORD({ title: 'renamed', updatedAt: 2000 })]))
  assert.equal(report.updated.length, 1)
  const [todo] = await store.all()
  assert.equal(todo.title, 'renamed')
  assert.equal(todo.updatedAt, 2000)
  assert.equal(todo.updatedBy, 'agent')
  assert.equal(todo.activity.at(-1).kind, 'synced')
})

test('pull keeps local edits when the remote side did not change', async (t) => {
  const { stateDir, store, remote } = await workspace(t)
  let clock = 1000
  const engine = createEngine({ store, stateDir, now: () => clock })
  await engine.pull(await remote([RECORD()]))

  // The user edits locally; the remote record is untouched (same updatedAt).
  await store.update((doc) => ({
    next: doc.todos.map((todo) => ({ ...todo, title: 'local title', updatedAt: 1500 })),
    result: null,
  }))

  clock = 2000
  const report = await engine.pull(await remote([RECORD()]))
  assert.equal(report.updated.length, 0)
  assert.deepEqual(report.conflicts, [])
  const [todo] = await store.all()
  assert.equal(todo.title, 'local title')
})

test('pull resolves a both-sides change with the configured policy', async (t) => {
  const { stateDir, store, remote } = await workspace(t)
  let clock = 1000
  const engine = createEngine({ store, stateDir, now: () => clock })
  await engine.pull(await remote([RECORD()]))

  await store.update((doc) => ({
    next: doc.todos.map((todo) => ({ ...todo, title: 'local', updatedAt: 5000 })),
    result: null,
  }))

  // Remote is newer -> remote wins under `newer`.
  clock = 6000
  const report = await engine.pull(await remote([RECORD({ title: 'remote', updatedAt: 9000 })]))
  assert.equal(report.conflicts.length, 1)
  assert.equal(report.conflicts[0].winner, 'remote')
  assert.equal((await store.all())[0].title, 'remote')
})

test('a local-wins conflict is reported and the local title survives', async (t) => {
  const { stateDir, store, remote } = await workspace(t)
  let clock = 1000
  const engine = createEngine({ store, stateDir, now: () => clock })
  await engine.pull(await remote([RECORD()]))
  await store.update((doc) => ({
    next: doc.todos.map((todo) => ({ ...todo, title: 'local', updatedAt: 9000 })),
    result: null,
  }))
  clock = 10000
  const report = await engine.pull(await remote([RECORD({ title: 'remote', updatedAt: 2000 })]))
  assert.equal(report.conflicts.length, 1)
  assert.equal(report.conflicts[0].winner, 'local')
  assert.equal((await store.all())[0].title, 'local')
})

test('pull reports records that vanished remotely without deleting them', async (t) => {
  const { stateDir, store, remote } = await workspace(t)
  let clock = 1000
  const engine = createEngine({ store, stateDir, now: () => clock })
  await engine.pull(await remote([RECORD()]))

  clock = 2000
  const report = await engine.pull(await remote([]))
  assert.equal(report.unlinked.length, 1)
  assert.equal(report.unlinked[0].remoteId, 'r1')
  assert.equal((await store.all()).length, 1, 'a vanished remote record must not delete the local todo')
})

test('a remote completion reaches a local todo that is still open', async (t) => {
  const { stateDir, store, remote } = await workspace(t)
  let clock = 1000
  const engine = createEngine({ store, stateDir, now: () => clock })
  await engine.pull(await remote([RECORD()]))
  assert.equal((await store.all())[0].status, 'open')

  // Somebody ticks it off in the downstream system. This is the flow the whole
  // connector exists for, so it must land locally.
  clock = 2000
  const report = await engine.pull(await remote([RECORD({ status: 'completed', updatedAt: 2000 })]))
  const todo = (await store.all())[0]
  assert.equal(todo.status, 'done', 'a completion made downstream must reach the local todo')
  assert.equal(report.unlinked.length, 0, 'and it must count as an update, not as a disappearance')
})

test('a finished remote record is not imported as a fresh todo', async (t) => {
  const { stateDir, store, remote } = await workspace(t)
  const engine = createEngine({ store, stateDir, now: () => 1000 })

  // The downstream has a long archive. Pointing a connector at such a system
  // must not dump that archive into the local list: history is not a todo.
  const report = await engine.pull(
    await remote([
      RECORD({ status: 'completed' }),
      RECORD({ id: 'r2', title: 'still open' }),
    ]),
  )
  const todos = await store.all()
  assert.equal(todos.length, 1, 'only the unfinished record becomes a todo')
  assert.equal(todos[0].title, 'still open')
  assert.equal(report.created.length, 1)
  assert.equal(report.skipped.length, 1)
  assert.match(report.skipped[0].reason, /远端已完成/)
})

test('pull recovers the mapping by title when the state file is lost', async (t) => {
  const { stateDir, store, remote } = await workspace(t)
  let clock = 1000
  const engine = createEngine({ store, stateDir, now: () => clock })
  await engine.pull(await remote([RECORD()]))
  await saveState(path.join(stateDir, 'demo.state.json'), { version: 1, links: {}, lastRun: null, lastResult: null })

  clock = 2000
  const report = await engine.pull(await remote([RECORD({ title: 'from remote', updatedAt: 1700000000001 })]))
  assert.equal(report.created.length, 0, 'the title match should recover instead of duplicating')
  assert.equal((await store.all()).length, 1)
})

test('pull re-attaches a pushed todo whose remoteId was not learned instead of duplicating it', async (t) => {
  const { stateDir, store, remote } = await workspace(t)
  const engine = createEngine({ store, stateDir, now: () => 1000 })
  // Agent-added todo with no connector tag, pushed once under pushScope=shared:
  // push() records the link with an empty remoteId (the downstream did not
  // report the new id back). The next pull sees the stored record by title.
  await store.update((doc) => ({
    next: [
      createTodoRecord({
        id: 't-1',
        title: 'agent todo',
        tags: [],
        createdAt: 1,
        now: 1,
      }),
    ],
    result: null,
  }))
  await saveState(path.join(stateDir, 'demo.state.json'), {
    version: 1,
    links: {
      't-1': {
        remoteId: '',
        localUpdatedAt: 1,
        remoteUpdatedAt: 0,
        localStatus: 'open',
        remoteStatus: 'open',
        lastSyncedAt: 1,
      },
    },
    lastRun: null,
    lastResult: null,
  })

  const report = await engine.pull(await remote([RECORD({ title: 'agent todo', updatedAt: 1700000000001 })]))
  assert.equal(report.created.length, 0, 'the pushed todo should be re-attached, not duplicated')
  const todos = await store.all()
  assert.equal(todos.length, 1)
  assert.equal(todos[0].id, 't-1')
  const saved = JSON.parse(await readFile(path.join(stateDir, 'demo.state.json'), 'utf8'))
  assert.equal(saved.links['t-1'].remoteId, 'r1')
})

test('pull skips records beyond maxPull', async (t) => {
  const { dir, stateDir, store } = await workspace(t)
  const engine = createEngine({ store, stateDir, now: () => 1000 })
  const records = Array.from({ length: 5 }, (_, i) => RECORD({ id: `r${i}`, title: `t${i}` }))
  const file = path.join(dir, 'many.json')
  await writeFile(file, JSON.stringify(records), 'utf8')
  const connector = parseConnector(
    `
version: 1
connector:
  name: demo
  enabled: true
  direction: pull
  limits: { maxPull: 2 }
client:
  name: demo
  executor:
    kind: cmd
    pull:
      run: cat ${file}
      parse: json
`,
    { source: 'test' },
  )
  const report = await engine.pull(connector)
  assert.equal(report.created.length, 2)
  assert.equal((await store.all()).length, 2)
})

test('dryRun reports what would change and writes nothing', async (t) => {
  const { stateDir, store, remote } = await workspace(t)
  const engine = createEngine({ store, stateDir, now: () => 1000 })
  const report = await engine.pull(await remote([RECORD()]), { dryRun: true })
  assert.equal(report.created.length, 1)
  assert.equal((await store.all()).length, 0)
})

test('pushScope defaults to shared: sends own-tagged and untagged todos, skips other connectors and inbox', async (t) => {
  const { dir, stateDir, store } = await workspace(t)
  const out = path.join(dir, 'pushed.json')
  const connector = captureConnector(out)

  await store.update((doc) => ({
    next: [
      createTodoRecord({ id: 't-1', title: 'ours', tags: ['client:demo'], createdAt: 1, now: 1 }),
      createTodoRecord({ id: 't-2', title: 'theirs', tags: ['client:other'], createdAt: 1, now: 1 }),
      createTodoRecord({ id: 't-3', title: 'inbox', tags: ['client:demo', 'inbox'], createdAt: 1, now: 1 }),
      createTodoRecord({ id: 't-4', title: 'agent', tags: [], createdAt: 1, now: 1 }),
      createTodoRecord({ id: 't-5', title: 'agent-tagged', tags: ['work'], createdAt: 1, now: 1 }),
    ],
    result: null,
  }))

  const engine = createEngine({ store, stateDir, now: () => 2000 })
  const report = await engine.push(connector)
  assert.equal(report.candidates, 3)
  assert.equal(report.pushed, 3)

  const sent = JSON.parse(await readFile(out, 'utf8'))
  assert.deepEqual(sent.map((item) => item.title).sort(), ['agent', 'agent-tagged', 'ours'])
  // No `mapping.push` and an identity pull mapping: the outgoing keys are the
  // pull paths themselves, so the title travels as `title`. v1.2 derives the
  // payload from the pull mapping instead of hardcoding remote field names —
  // see lib/engine.js buildDefaultPushPayload.
  const ours = sent.find((item) => item.title === 'ours')
  assert.equal(ours.description, undefined, 'an empty description is omitted, not sent as an empty string')
  assert.equal(ours.tags.includes('client:demo'), true)
})

test('pushScope=owned only pushes todos carrying the connector tag', async (t) => {
  const { dir, stateDir, store } = await workspace(t)
  const out = path.join(dir, 'pushed.json')
  const connector = captureConnector(out, { pushScope: 'owned' })

  await store.update((doc) => ({
    next: [
      createTodoRecord({ id: 't-1', title: 'ours', tags: ['client:demo'], createdAt: 1, now: 1 }),
      createTodoRecord({ id: 't-2', title: 'agent', tags: [], createdAt: 1, now: 1 }),
      createTodoRecord({ id: 't-3', title: 'other', tags: ['client:other'], createdAt: 1, now: 1 }),
    ],
    result: null,
  }))

  const engine = createEngine({ store, stateDir, now: () => 2000 })
  const report = await engine.push(connector)
  assert.equal(report.candidates, 1)
  assert.equal(report.pushed, 1)
  const sent = JSON.parse(await readFile(out, 'utf8'))
  assert.deepEqual(sent.map((item) => item.title), ['ours'])
})

test('pushScope=all pushes every local todo, including other connectors', async (t) => {
  const { dir, stateDir, store } = await workspace(t)
  const out = path.join(dir, 'pushed.json')
  const connector = captureConnector(out, { pushScope: 'all' })

  await store.update((doc) => ({
    next: [
      createTodoRecord({ id: 't-1', title: 'ours', tags: ['client:demo'], createdAt: 1, now: 1 }),
      createTodoRecord({ id: 't-2', title: 'other', tags: ['client:other'], createdAt: 1, now: 1 }),
      createTodoRecord({ id: 't-3', title: 'agent', tags: [], createdAt: 1, now: 1 }),
      createTodoRecord({ id: 't-4', title: 'inbox', tags: ['client:demo', 'inbox'], createdAt: 1, now: 1 }),
    ],
    result: null,
  }))

  const engine = createEngine({ store, stateDir, now: () => 2000 })
  const report = await engine.push(connector)
  assert.equal(report.candidates, 3)
  assert.equal(report.pushed, 3)
  const sent = JSON.parse(await readFile(out, 'utf8'))
  assert.deepEqual(sent.map((item) => item.title).sort(), ['agent', 'other', 'ours'])
})

test('inbox-tagged todos are skipped in every pushScope', async (t) => {
  for (const pushScope of ['owned', 'shared', 'all']) {
    const { dir, stateDir, store } = await workspace(t)
    const out = path.join(dir, 'pushed.json')
    const connector = captureConnector(out, { pushScope })
    await store.update((doc) => ({
      next: [
        createTodoRecord({ id: 't-1', title: 'inbox-own', tags: ['client:demo', 'inbox'], createdAt: 1, now: 1 }),
        createTodoRecord({ id: 't-2', title: 'inbox-plain', tags: ['inbox'], createdAt: 1, now: 1 }),
      ],
      result: null,
    }))
    const engine = createEngine({ store, stateDir, now: () => 2000 })
    const report = await engine.push(connector)
    assert.equal(report.candidates, 0, `${pushScope} must skip inbox-tagged todos`)
    assert.equal(report.pushed, 0)
    await assert.rejects(readFile(out, 'utf8'), { code: 'ENOENT' })
  }
})

test('push does not resend an unchanged todo, but does resend an edited one', async (t) => {
  const { dir, stateDir, store } = await workspace(t)
  const out = path.join(dir, 'pushed.json')
  const connector = captureConnector(out)
  let clock = 1000
  const engine = createEngine({ store, stateDir, now: () => clock })

  await store.update((doc) => ({ next: [createTodoRecord({ id: 't-1', title: 'a', tags: ['client:demo'], createdAt: 1, now: 1 })], result: null }))
  const first = await engine.push(connector)
  assert.equal(first.pushed, 1)

  clock = 2000
  const second = await engine.push(connector)
  assert.equal(second.pushed, 0, 'unchanged todos must not be pushed again')

  await store.update((doc) => ({ next: doc.todos.map((todo) => ({ ...todo, title: 'b', updatedAt: 3000 })), result: null }))
  clock = 3000
  const third = await engine.push(connector)
  assert.equal(third.pushed, 1)
  const sent = JSON.parse(await readFile(out, 'utf8'))
  assert.equal(sent[0].title, 'b', 'a batch push always sends an array')
})

test('push honours a template tree in mapping.push', async (t) => {
  const { dir, stateDir, store } = await workspace(t)
  const out = path.join(dir, 'pushed.json')
  const connector = captureConnector(out, {
    extra: `mapping:
  id: id
  push:
    content: "\${todo.title}"
    due: "\${todo.dueAt}"
    done: "\${todo.status}"
    labels: "\${todo.tags}"
    client: "\${client.name}"
`,
  })
  await store.update((doc) => ({
    next: [
      createTodoRecord({
        id: 't-1',
        title: 'ship it',
        status: 'done',
        dueAt: '2026-01-02T00:00:00.000Z',
        tags: ['client:demo'],
        createdAt: 1,
        now: 1,
      }),
    ],
    result: null,
  }))
  const engine = createEngine({ store, stateDir, now: () => 2000 })
  await engine.push(connector)
  const sent = JSON.parse(await readFile(out, 'utf8'))
  assert.equal(sent.length, 1)
  assert.equal(sent[0].content, 'ship it')
  assert.equal(sent[0].due, '2026-01-02T00:00:00.000Z')
  assert.equal(sent[0].done, 'done')
  assert.equal(sent[0].client, 'demo')
})

test('buildPushPayload derives the outgoing keys from the pull mapping', () => {
  // The identity case: local field names are also the remote's.
  const identity = parseConnector(
    `
version: 1
connector: { name: demo }
client:
  name: demo
  executor:
    kind: cmd
    pull: { run: echo }
    push: { run: cat }
`,
    { source: 'test' },
  )
  const todo = { id: 't-1', title: 'x', description: 'd', dueAt: null, status: 'open', priority: 'high', tags: ['client:demo'] }
  const payload = buildPushPayload(todo, { remoteId: 'r1' }, identity, 1000)
  assert.equal(payload.title, 'x')
  assert.equal(payload.description, 'd')
  // The default payload inverts the pull vocabulary: local `open` maps to the
  // remote word `pending` via the push fallback.
  assert.equal(payload.status, 'pending')
  // Local `high` has no entry in the default pull priority map, so it goes
  // through PRIORITY_PUSH_FALLBACK as `M`.
  assert.equal(payload.priority, 'M')
  assert.equal('dueAt' in payload, false, 'nulls are omitted, not sent')
  assert.equal(payload.id, 'r1')
})

test('buildPushPayload renames keys for a TaskWarrior-shaped mapping', () => {
  // v1.2 bug B/C regression: an `id` key makes `task import -` ADD a duplicate
  // instead of editing; `dueAt` is not TaskWarrior's field name (`due` is). Both
  // are fixed by reading the outgoing key off `mapping.pull`.
  const connector = parseConnector(
    `
version: 1
connector: { name: tw }
client:
  name: tw
  executor:
    kind: cmd
    pull: { run: echo }
    push: { run: cat }
mapping:
  id: uuid
  title: description
  dueAt: due
  status:
    path: status
    map: { pending: open, completed: done }
  priority:
    path: priority
    map: { H: urgent, M: high }
  updatedAt: modified
  tags: tags
`,
    { source: 'test' },
  )
  const todo = {
    id: 't-1',
    title: '买牛奶',
    description: '两升',
    dueAt: '2026-12-01T01:00:00.000Z',
    status: 'done',
    priority: 'urgent',
    tags: ['client:tw', 'tw'],
  }
  const payload = buildPushPayload(todo, { remoteId: '104be7ac' }, connector, 1000)
  assert.equal(payload.uuid, '104be7ac', 'the remote id must travel as the pull-side id key')
  assert.equal(payload.id, undefined, 'an `id` key would make task import create a duplicate')
  assert.equal(payload.description, '买牛奶', 'the local title lands on the declared description key')
  assert.equal(payload.due, todo.dueAt)
  assert.equal(payload.dueAt, undefined)
  assert.equal(payload.status, 'completed', 'the pull map is inverted for push')
  assert.equal(payload.priority, 'H')
})

test('a declared key always beats an undeclared fallback', () => {
  // TaskWarrior maps title -> description, so the local description would
  // resolve to the same remote key. The declared mapping must win; otherwise the
  // description would overwrite the task text.
  const connector = parseConnector(
    `
version: 1
connector: { name: tw }
client:
  name: tw
  executor:
    kind: cmd
    pull: { run: echo }
    push: { run: cat }
mapping:
  id: uuid
  title: description
`,
    { source: 'test' },
  )
  const todo = { id: 't-1', title: 'task text', description: 'extra notes', status: 'open', priority: 'normal', tags: [] }
  const payload = buildPushPayload(todo, undefined, connector, 1000)
  assert.equal(payload.description, 'task text')
})

test('buildDefaultPushPayload nests dotted paths like Feishu fields', () => {
  const connector = parseConnector(
    `
version: 1
connector: { name: feishu }
client:
  name: feishu
  executor:
    kind: cmd
    pull: { run: echo }
    push: { run: cat }
mapping:
  id: record_id
  title: fields.任务名称
`,
    { source: 'test' },
  )
  const todo = { id: 't-1', title: '写周报', description: '', status: 'open', priority: 'normal', tags: [] }
  const payload = buildPushPayload(todo, { remoteId: 'rec-9' }, connector, 1000)
  assert.equal(payload.record_id, 'rec-9')
  assert.deepEqual(payload.fields, { 任务名称: '写周报' })
})

test('a local edit still reaches the downstream after an intervening pull', async (t) => {
  // v1.2 bug A regression. Pull runs before push in a `both` connector, and v1.1
  // wrote `localUpdatedAt = todo.updatedAt` from the "nothing changed remotely"
  // branch. That swallowed the user's unpushed edit, so the next push computed
  // `changedLocally === false` and dropped it — the connector looked like a
  // one-way import. The watermark now only advances when the local side did not
  // move since the last sync.
  const { dir, stateDir, store } = await workspace(t)
  const out = path.join(dir, 'pushed.json')
  const sent = path.join(dir, 'remote.json')
  await writeFile(sent, JSON.stringify([RECORD({ id: 'r1', title: 'remote title' })]))

  const connector = parseConnector(
    `
version: 1
connector: { name: demo, enabled: true }
client:
  name: demo
  executor:
    kind: cmd
    pull:
      run: "cat ${sent}"
      parse: json
    push:
      run: "cat > ${out}"
      stdin: batch
mapping:
  id: id
  title: title
  status: status
  updatedAt: updatedAt
`,
    { source: 'test' },
  )

  let clock = 1000
  const engine = createEngine({ store, stateDir, now: () => clock })

  // 1. Pull creates the local todo from the remote record.
  const first = await engine.pull(connector)
  assert.equal(first.created.length, 1)
  const [created] = await store.all()

  // 2. The user edits it here, and time moves on.
  clock = 5000
  await store.update((doc) => ({
    next: doc.todos.map((todo) => (todo.id === created.id ? { ...todo, title: 'edited here', updatedAt: 5000 } : todo)),
    result: null,
  }))

  // 3. A pull runs again with an UNCHANGED remote record (this is what used to
  //    eat the edit).
  clock = 6000
  const second = await engine.pull(connector)
  assert.equal(second.updated.length, 0, 'an unchanged remote record must not overwrite the local edit')

  // 4. The push must still see the edit as pending and send it.
  clock = 7000
  const pushed = await engine.push(connector)
  assert.equal(pushed.pushed, 1, 'the local edit must survive an intervening pull')
  const batch = JSON.parse(await readFile(out, 'utf8'))
  assert.equal(batch[0].title, 'edited here')
  assert.equal(batch[0].id, 'r1', 'the push must address the existing remote record')
})

test('push records the remote id so a later pull can match' , async (t) => {
  const { dir, stateDir, store } = await workspace(t)
  const connector = captureConnector(path.join(dir, 'pushed.json'))
  const engine = createEngine({ store, stateDir, now: () => 1000 })
  await store.update((doc) => ({ next: [createTodoRecord({ id: 't-1', title: 'a', tags: ['client:demo'], createdAt: 1, now: 1 })], result: null }))
  await engine.push(connector)
  const state = await loadState(path.join(stateDir, 'demo.state.json'))
  assert.equal(state.links['t-1'] !== undefined, true)
  assert.equal(state.links['t-1'].localUpdatedAt, 1)
})

test('sync runs pull then push for a both-direction connector', async (t) => {
  const { dir, stateDir, store } = await workspace(t)
  const out = path.join(dir, 'pushed.json')
  const connector = captureConnector(out)
  const engine = createEngine({ store, stateDir, now: () => 1000 })
  const report = await engine.sync(connector)
  assert.equal(report.direction, 'both')
  assert.equal(report.parts.length, 2)
  assert.equal(report.parts[0].direction, 'pull')
  assert.equal(report.parts[1].direction, 'push')
})

test('concurrent syncs of one connector share a single run', async (t) => {
  const { stateDir, store, remote } = await workspace(t)
  const engine = createEngine({ store, stateDir, now: () => 1000 })
  const connector = await remote([RECORD()])
  const [a, b] = await Promise.all([engine.sync(connector), engine.sync(connector)])
  assert.equal(a, b, 'the second call must join the in-flight run rather than duplicate it')
  assert.equal((await store.all()).length, 1)
})

test('a failing connector surfaces a readable error and leaves the store intact', async (t) => {
  const { stateDir, store, remote } = await workspace(t)
  const connector = parseConnector(
    `
version: 1
connector: { name: demo, enabled: true, direction: pull }
client:
  name: demo
  executor:
    kind: cmd
    pull: { run: "exit 3", parse: json }
`,
    { source: 'test' },
  )
  const engine = createEngine({ store, stateDir, now: () => 1000 })
  await assert.rejects(
    engine.pull(connector),
    (error) => error.reason === 'exec-failed' && /退出码 3/.test(error.message),
  )
  assert.equal((await store.all()).length, 0)
})
