/**
 * Tests for lib/mirror.js — the V2 hub ↔ local todo-store mirror.
 *
 * A fake hub client keeps the document + revision in memory and throws a real
 * `ConnectorError('revision-conflict')` when a PUT's expected revision is stale,
 * so the CAS retry path is exercised the same way the HTTP hub triggers it.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, readFile, rm } from 'node:fs/promises'

import { createMirror, mergeDocuments } from '../lib/mirror.js'
import { createStore } from '../lib/store.js'
import { ConnectorError } from '../lib/errors.js'
import { createManager } from '../lib/manager.js'

const silentLogger = { info() {}, warn() {}, error() {} }

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function todo(id, updatedAt, patch = {}) {
  // createdAt must be present: store normalization defaults a missing
  // createdAt to Date.now(), which would make a hand-written fixture change on
  // every read and never converge.
  return { id, title: `todo ${id}`, status: 'pending', createdAt: updatedAt, updatedAt, ...patch }
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/** In-memory hub client double: readFile/putFile with CAS. */
function fakeHub({ todos = [], trash = [], readDelayMs = 0 } = {}) {
  let revision = 0
  let doc = { version: 2, todos: clone(todos), trash: clone(trash) }
  const calls = { reads: 0, writes: 0 }
  return {
    calls,
    get revision() {
      return revision
    },
    peek() {
      return clone(doc)
    },
    seed(next) {
      doc = { version: 2, todos: [], trash: [], ...clone(next) }
      revision += 1
      return revision
    },
    client: {
      async readFile() {
        calls.reads += 1
        if (readDelayMs > 0) await sleep(readDelayMs)
        return { doc: clone(doc), revision }
      },
      async putFile(name, next, expected) {
        calls.writes += 1
        if (expected !== revision) {
          throw new ConnectorError('revision-conflict', `revision ${expected} 已过期，hub 当前是 ${revision}`, { revision })
        }
        doc = clone(next)
        revision += 1
        return { revision }
      },
    },
  }
}

async function setup(t, { logger = silentLogger, intervalMs = 20, readDelayMs = 0 } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'gtc-mirror-'))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  const file = path.join(dir, 'todos.json')
  const localStore = createStore({ file, logger: silentLogger })
  const hub = fakeHub({ readDelayMs })
  const mirror = createMirror({ localStore, hubClient: hub.client, logger, intervalMs })
  t.after(() => mirror.stop())
  return { dir, file, localStore, hub, mirror }
}

test('local new todo is pushed to an empty hub once, and the next cycle does not echo a write', async (t) => {
  const { localStore, hub, mirror } = await setup(t)
  await localStore.update(() => ({ next: [todo('a', 100)], result: null }))

  const first = await mirror.syncOnce()
  assert.equal(first.hubWritten, true)
  assert.equal(first.localWritten, false)
  assert.equal(first.hubRevision, 1)
  assert.equal(hub.revision, 1)
  assert.equal(hub.calls.writes, 1)
  assert.deepEqual(hub.peek().todos.map((item) => item.id), ['a'])
  assert.equal(hub.peek().todos[0].updatedAt, 100)

  const status1 = mirror.status()
  assert.equal(status1.enabled, true)
  assert.equal(status1.lastHubRevision, 1)
  assert.equal(status1.lastError, null)
  assert.equal(status1.cycles, 1)
  assert.equal(status1.hubWrites, 1)
  assert.equal(status1.localWrites, 0)
  assert.ok(typeof status1.lastSyncAt === 'number')
  assert.equal(typeof status1.lastLocalRevision, 'string')

  // Second cycle: both sides already agree — no PUT, no local rewrite.
  const second = await mirror.syncOnce()
  assert.equal(second.hubWritten, false)
  assert.equal(second.localWritten, false)
  assert.equal(hub.calls.writes, 1)
  assert.equal(mirror.status().hubWrites, 1)
  assert.equal(mirror.status().localWrites, 0)
  assert.equal(mirror.status().cycles, 2)
})

test('a todo added on the hub (another instance) is written into the local todos.json', async (t) => {
  const { file, hub, mirror } = await setup(t)
  hub.seed({ todos: [todo('h', 200, { title: 'from hub' })] })
  const beforeWrites = hub.calls.writes

  const summary = await mirror.syncOnce()
  assert.equal(summary.hubWritten, false)
  assert.equal(summary.localWritten, true)
  assert.equal(hub.calls.writes, beforeWrites)

  const disk = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(disk.version, 2)
  assert.deepEqual(disk.todos.map((item) => item.id), ['h'])
  assert.equal(disk.todos[0].title, 'from hub')
  assert.deepEqual(disk.trash, [])
  assert.equal(mirror.status().localWrites, 1)

  // Converged: the next cycle is quiet on both sides.
  const again = await mirror.syncOnce()
  assert.equal(again.hubWritten, false)
  assert.equal(again.localWritten, false)
})

test('edit conflict: the newer updatedAt wins, local or hub', async (t) => {
  // Local newer.
  {
    const { localStore, hub, mirror } = await setup(t)
    hub.seed({ todos: [todo('x', 100, { title: 'hub old' })] })
    await localStore.update(() => ({ next: [todo('x', 200, { title: 'local new' })], result: null }))
    const summary = await mirror.syncOnce()
    assert.equal(summary.hubWritten, true)
    assert.equal(summary.localWritten, false)
    assert.equal(hub.peek().todos[0].title, 'local new')
    assert.equal((await localStore.read()).todos[0].title, 'local new')
  }
  // Hub newer.
  {
    const { localStore, hub, mirror } = await setup(t)
    hub.seed({ todos: [todo('y', 300, { title: 'hub new' })] })
    await localStore.update(() => ({ next: [todo('y', 200, { title: 'local old' })], result: null }))
    const summary = await mirror.syncOnce()
    assert.equal(summary.hubWritten, false)
    assert.equal(summary.localWritten, true)
    assert.equal((await localStore.read()).todos[0].title, 'hub new')
    assert.equal(hub.peek().todos[0].title, 'hub new')
  }
})

test('updatedAt tie goes to the hub (documented rule)', async (t) => {
  const { file, localStore, hub, mirror } = await setup(t)
  hub.seed({ todos: [todo('tie', 500, { title: 'hub copy' })] })
  await localStore.update(() => ({ next: [todo('tie', 500, { title: 'local copy' })], result: null }))
  const summary = await mirror.syncOnce()
  // Hub wins the tie → merged equals the hub doc, only the local file changes.
  assert.equal(summary.hubWritten, false)
  assert.equal(summary.localWritten, true)
  const disk = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(disk.todos[0].title, 'hub copy')
  const again = await mirror.syncOnce()
  assert.equal(again.hubWritten, false)
  assert.equal(again.localWritten, false)
})

test('a concurrent hub write between read and PUT causes a revision-conflict retry that merges both changes', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'gtc-mirror-race-'))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  const localStore = createStore({ file: path.join(dir, 'todos.json'), logger: silentLogger })
  await localStore.update(() => ({ next: [todo('a', 100)], result: null }))

  let revision = 0
  let doc = { version: 2, todos: [], trash: [] }
  let writes = 0
  let raced = false
  const client = {
    async readFile() {
      return { doc: clone(doc), revision }
    },
    async putFile(name, next, expected) {
      writes += 1
      if (!raced) {
        // Another instance writes to the hub after our read but before our CAS.
        raced = true
        doc = { version: 2, todos: [...doc.todos, todo('b', 50)], trash: [] }
        revision += 1
      }
      if (expected !== revision) {
        throw new ConnectorError('revision-conflict', 'stale revision', { revision })
      }
      doc = clone(next)
      revision += 1
      return { revision }
    },
  }
  const mirror = createMirror({ localStore, hubClient: client, logger: silentLogger, intervalMs: 20 })
  t.after(() => mirror.stop())

  const summary = await mirror.syncOnce()
  assert.equal(summary.attempts, 2)
  assert.equal(writes, 2)
  assert.equal(summary.hubWritten, true)
  // rev 0 → conflicting PUT (the other instance's write takes rev to 1) → retry
  // reads rev 1 and the PUT succeeds at rev 2.
  assert.equal(summary.hubRevision, 2)
  assert.deepEqual(doc.todos.map((item) => item.id).sort(), ['a', 'b'])
  assert.equal(mirror.status().lastError, null)
  assert.equal(mirror.status().lastHubRevision, 2)
})

test('a tombstoned todo is not resurrected, while a live edit newer than the tombstone survives', async (t) => {
  const { localStore, hub, mirror } = await setup(t)
  await localStore.update((doc) => {
    doc.trash = [
      { id: 'gone', at: 500, by: 'human', extra: 'kept' },
      { id: 'revived', at: 100, by: 'agent' },
    ]
    return { next: [todo('revived', 300, { title: 'edited after delete' })], result: null }
  })
  hub.seed({
    todos: [
      todo('gone', 400),
      todo('revived', 200, { title: 'old copy' }),
    ],
    trash: [],
  })

  const summary = await mirror.syncOnce()
  assert.equal(summary.hubWritten, true)
  const hubDoc = hub.peek()
  // 'gone' is dropped (trash.at 500 >= updatedAt 400); 'revived' survives
  // because its update (300) is newer than the tombstone (100).
  assert.deepEqual(hubDoc.todos.map((item) => item.id), ['revived'])
  assert.equal(hubDoc.todos[0].title, 'edited after delete')
  const hubTrash = new Map(hubDoc.trash.map((entry) => [entry.id, entry]))
  assert.equal(hubTrash.get('gone').extra, 'kept')
  assert.equal(hubTrash.get('revived').at, 100)

  const localDoc = await localStore.read()
  assert.deepEqual(localDoc.todos.map((item) => item.id), ['revived'])
  assert.equal(localDoc.trash.length, 2)

  const again = await mirror.syncOnce()
  assert.equal(again.hubWritten, false)
  assert.equal(again.localWritten, false)
})

test('trash union keeps unknown fields and the larger `at`, with hub winning ties', () => {
  const local = {
    todos: [],
    trash: [
      { id: 'x', at: 100, by: 'human', localOnly: 1 },
      { id: 'y', at: 700, by: 'agent', note: 'local' },
      { id: 'tie', at: 400, by: 'human', side: 'local' },
      { noId: true, at: 5 },
    ],
  }
  const hub = {
    todos: [],
    trash: [
      { id: 'x', at: 200, by: 'agent', hubOnly: 2 },
      { id: 'y', at: 300, by: 'human', note: 'hub' },
      { id: 'tie', at: 400, by: 'agent', side: 'hub' },
      { noId: true, at: 5 },
    ],
  }
  const merged = mergeDocuments(local, hub)
  const byId = new Map(merged.trash.map((entry) => [entry.id, entry]))
  assert.equal(byId.get('x').at, 200)
  assert.equal(byId.get('x').hubOnly, 2)
  assert.equal(byId.get('y').at, 700)
  assert.equal(byId.get('y').note, 'local')
  assert.equal(byId.get('tie').side, 'hub')
  // Entries without a usable id are preserved once, not a tombstone trigger.
  assert.equal(merged.trash.filter((entry) => entry.id === undefined).length, 1)
  // Sorted by `at` descending.
  assert.deepEqual(merged.trash.map((entry) => entry.at), [700, 400, 200, 5])
})

test('hub unavailable: syncOnce rejects, status.lastError is set, and start()/periodic cycles never crash', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'gtc-mirror-down-'))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  const localStore = createStore({ file: path.join(dir, 'todos.json'), logger: silentLogger })
  const warnings = []
  const logger = {
    info() {},
    warn(message) {
      warnings.push(message)
    },
    error() {},
  }
  let down = true
  const hub = fakeHub()
  const client = {
    async readFile(name) {
      if (down) throw new ConnectorError('hub-unavailable', 'hub 127.0.0.1:1 不可达')
      return hub.client.readFile(name)
    },
    async putFile(name, next, expected) {
      if (down) throw new ConnectorError('hub-unavailable', 'hub 127.0.0.1:1 不可达')
      return hub.client.putFile(name, next, expected)
    },
  }
  const mirror = createMirror({ localStore, hubClient: client, logger, intervalMs: 10 })
  t.after(() => mirror.stop())

  await assert.rejects(
    () => mirror.syncOnce(),
    (error) => error instanceof ConnectorError && error.reason === 'hub-unavailable',
  )
  assert.match(mirror.status().lastError, /不可达/)
  assert.equal(mirror.status().cycles, 1)
  assert.equal(mirror.status().lastSyncAt, null)
  assert.equal(mirror.status().lastHubRevision, null)

  // start() resolves even though the first reconcile fails; the timer still arms.
  await mirror.start()
  assert.equal(mirror.status().started, true)
  assert.ok(warnings.length >= 1)
  await sleep(40)
  assert.ok(mirror.status().cycles >= 2, 'periodic cycle ran')
  assert.ok(warnings.length >= 2, 'periodic failure was logged as a warning')

  // stop() is idempotent and actually stops the timer.
  await mirror.stop()
  await mirror.stop()
  const frozenCycles = mirror.status().cycles
  await sleep(30)
  assert.equal(mirror.status().cycles, frozenCycles)

  // Hub comes back; a fresh start reconciles the local todo and recovers.
  await localStore.update(() => ({ next: [todo('back', 100)], result: null }))
  down = false
  const mirror2 = createMirror({ localStore, hubClient: client, logger, intervalMs: 10 })
  t.after(() => mirror2.stop())
  await mirror2.start()
  assert.equal(mirror2.status().lastError, null)
  assert.deepEqual(hub.peek().todos.map((item) => item.id), ['back'])
  await mirror2.stop()
})

test('concurrent syncOnce calls coalesce into one in-flight cycle; reconcile is the same function', async (t) => {
  const { localStore, hub, mirror } = await setup(t, { readDelayMs: 25 })
  await localStore.update(() => ({ next: [todo('a', 100)], result: null }))

  const first = mirror.syncOnce()
  const second = mirror.syncOnce()
  assert.equal(first, second, 'second call returns the in-flight promise')
  assert.equal(mirror.reconcile, mirror.syncOnce)
  const summary = await first
  assert.equal(summary.hubWritten, true)
  assert.equal(mirror.status().cycles, 1)
  assert.equal(hub.calls.reads, 1)
  assert.equal(hub.calls.writes, 1)
})

test('a local edit during the cycle is retried instead of being clobbered', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'gtc-mirror-localrace-'))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  const file = path.join(dir, 'todos.json')
  const localStore = createStore({ file, logger: silentLogger })
  await localStore.update(() => ({ next: [todo('a', 100, { title: 'v1' })], result: null }))

  const hub = fakeHub()
  // A hub-only todo makes the merged document differ from local, so the cycle
  // necessarily reaches the local write step.
  hub.seed({ todos: [todo('h', 400)] })
  let touched = false
  const client = {
    async readFile(name) {
      return hub.client.readFile(name)
    },
    async putFile(name, next, expected) {
      if (!touched) {
        touched = true
        // The upstream plugin edits the local file while we are writing the hub.
        await localStore.update(() => ({ next: [todo('a', 200, { title: 'local v2' })], result: null }))
      }
      return hub.client.putFile(name, next, expected)
    },
  }
  const mirror = createMirror({ localStore, hubClient: client, logger: silentLogger, intervalMs: 20 })
  t.after(() => mirror.stop())

  const summary = await mirror.syncOnce()
  assert.equal(summary.attempts, 2)
  const localTitles = new Map((await localStore.read()).todos.map((item) => [item.id, item.title]))
  const hubTitles = new Map(hub.peek().todos.map((item) => [item.id, item.title]))
  assert.equal(localTitles.get('a'), 'local v2')
  assert.equal(hubTitles.get('a'), 'local v2')
  assert.equal(localTitles.get('h'), 'todo h')
  assert.equal(hubTitles.get('h'), 'todo h')
  assert.equal(mirror.status().lastError, null)
})

test('manager.start() reconciles hub↔local before scheduling, and manager.sync() writes hub changes back immediately', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'gtc-mirror-manager-'))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  // A real HTTP fake of the hub's file-manager envelope (`{ok, data}` / `{ok, reason, error}`).
  let revision = 0
  let doc = { version: 2, todos: [], trash: [] }
  let puts = 0
  const server = createServer((request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      const send = (status, payload) => {
        response.writeHead(status, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify(payload))
      }
      if (request.url === '/v1/files/todo-store' && request.method === 'GET') {
        send(200, {
          ok: true,
          data: { name: 'todo-store', revision, exists: revision > 0, version: 2, todos: doc.todos, trash: doc.trash, doc },
        })
        return
      }
      if (request.url === '/v1/files/todo-store' && request.method === 'PUT') {
        let body
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          send(400, { ok: false, reason: 'invalid-request', error: 'bad json' })
          return
        }
        if (body.revision !== revision) {
          send(409, { ok: false, reason: 'revision-conflict', error: 'stale revision', revision })
          return
        }
        doc = { version: 2, todos: body.doc.todos, trash: body.doc.trash ?? [] }
        revision += 1
        puts += 1
        send(200, { ok: true, data: { name: 'todo-store', revision } })
        return
      }
      // Anything else (e.g. the run-log push) is a 404 for this fake.
      send(404, { ok: false, reason: 'not-found', error: `unexpected ${request.method} ${request.url}` })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const { port } = server.address()

  const file = path.join(dir, 'todos.json')
  const localStore = createStore({ file, logger: silentLogger })
  await localStore.update(() => ({ next: [todo('local', 100, { title: 'local task' })], result: null }))

  const registry = createManager({
    config: {
      dataDir: path.join(dir, 'plugin'),
      storePath: file,
      fileProxy: 'hub',
      hub: { url: `http://127.0.0.1:${port}`, timeoutMs: 2000, mirrorIntervalMs: 60_000 },
    },
    logger: silentLogger,
    now: () => 1000,
  })
  t.after(() => registry.stop())

  await registry.start()
  // The initial reconcile ran inside start() before it resolved.
  assert.equal(puts, 1)
  assert.equal(revision, 1)
  assert.deepEqual(doc.todos.map((item) => item.id), ['local'])
  assert.equal(registry.mirror.status().lastHubRevision, 1)
  assert.equal(registry.mirror.status().lastError, null)
  assert.equal(registry.store.kind, 'hub-proxy')

  // Another instance edits the hub; the mirror timer is 60s away.
  doc = {
    version: 2,
    todos: [...doc.todos, todo('remote', 200, { title: 'remote task' })],
    trash: [],
  }
  revision += 1
  assert.deepEqual((await localStore.read()).todos.map((item) => item.id), ['local'])

  // A connector sync finishes → manager.sync() triggers the on-demand reconcile.
  const CONNECTOR = [
    'version: 1',
    'connector:',
    '  name: demo',
    '  enabled: false',
    '  direction: pull',
    'client:',
    '  name: demo',
    '  executor:',
    '    kind: cmd',
    '    pull:',
    '      run: "echo \'[]\'"',
    '      parse: json',
    '',
  ].join('\n')
  await registry.writeConnector('demo', CONNECTOR)
  await registry.sync('demo', { reason: 'manual' })

  const localNow = await localStore.read()
  assert.deepEqual(localNow.todos.map((item) => item.id).sort(), ['local', 'remote'])
  assert.equal(localNow.todos.find((item) => item.id === 'remote').title, 'remote task')
  // The hub-originated change needed no mirror PUT: the engine's own pull sync
  // may PUT the hub-proxied store, but the mirror's write counter must not move.
  assert.equal(registry.mirror.status().hubWrites, 1)
  assert.equal(registry.mirror.status().lastHubRevision, revision)
  assert.deepEqual(doc.todos.map((item) => item.id).sort(), ['local', 'remote'])
  await registry.stop()
})
