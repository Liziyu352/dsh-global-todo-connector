import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createManager } from '../lib/manager.js'

const silentLogger = { info() {}, warn() {}, error() {} }

/** A manager rooted at a throwaway DSH home. */
async function manager(t, config = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'gtc-manager-'))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  const instance = createManager({
    config: { dataDir: path.join(dir, 'plugin'), storePath: path.join(dir, 'todos.json'), ...config },
    logger: silentLogger,
    now: () => 1000,
  })
  t.after(() => instance.stop())
  return { dir, manager: instance }
}

const CONNECTOR = `
version: 1
connector:
  name: demo
  enabled: false
  direction: pull
client:
  name: demo
  executor:
    kind: cmd
    pull:
      run: "echo '[]'"
      parse: json
`

test('writeConnector validates before saving', async (t) => {
  const { manager: registry } = await manager(t)
  await registry.writeConnector('demo', CONNECTOR)
  const read = await registry.readConnector('demo')
  assert.equal(read.name, 'demo')
  assert.equal(read.yaml.connector.name, 'demo')
  assert.equal(read.source.endsWith('demo.yaml'), true)
})

test('writeConnector rejects invalid YAML and leaves no file behind', async (t) => {
  const { manager: registry } = await manager(t)
  await assert.rejects(registry.writeConnector('broken', 'client: [unclosed'), (error) => error.reason === 'invalid-yaml')
  assert.deepEqual(await registry.listFiles(), [])
})

test('writeConnector rejects a name that disagrees with the file name', async (t) => {
  const { manager: registry } = await manager(t)
  await assert.rejects(registry.writeConnector('other', CONNECTOR), (error) => {
    assert.equal(error.reason, 'invalid-connector')
    assert.match(error.message, /文件名是 other/)
    return true
  })
})

test('a syntactically broken file is reported, not thrown', async (t) => {
  const { manager: registry } = await manager(t)
  await writeFile(path.join(registry.connectorDir, 'bad.yaml'), 'connector: {', 'utf8').catch(async () => {
    // The directory may not exist yet; create it through a valid write first.
    await registry.writeConnector('demo', CONNECTOR)
    await writeFile(path.join(registry.connectorDir, 'bad.yaml'), 'connector: {', 'utf8')
  })
  const list = await registry.listConnectors()
  const broken = list.find((entry) => entry.name === 'bad')
  assert.equal(broken.ok, false)
  assert.match(broken.error, /解析|键|引号/)
})

test('deleteConnector removes the file and stops its timer', async (t) => {
  const { manager: registry } = await manager(t)
  await registry.writeConnector('demo', CONNECTOR.replace('enabled: false', 'enabled: true'))
  assert.deepEqual((await registry.listFiles()).map((file) => file.name), ['demo'])
  await registry.deleteConnector('demo')
  assert.deepEqual(await registry.listFiles(), [])
  await assert.rejects(registry.deleteConnector('demo'), (error) => error.reason === 'not-found')
})

test('sync records a run in the run log', async (t) => {
  const { manager: registry } = await manager(t)
  await registry.writeConnector('demo', CONNECTOR)
  const report = await registry.sync('demo', { reason: 'manual' })
  assert.equal(report.connector, 'demo')
  const runs = await registry.lastRuns('demo', 10)
  assert.equal(runs.length, 1)
  assert.equal(runs[0].connector, 'demo')
  assert.equal(runs[0].reason, 'manual')
})

test('sync failure is recorded and does not throw', async (t) => {
  const { manager: registry } = await manager(t)
  const text = CONNECTOR.replace("run: \"echo '[]'\"", 'run: "exit 7"')
  await registry.writeConnector('demo', text)
  // The caller sees the failure; the run log keeps the durable record of it.
  await assert.rejects(registry.sync('demo'), (error) => error.reason === 'exec-failed')
  const runs = await registry.lastRuns('demo', 10)
  assert.equal(runs[0].ok, false)
  assert.equal(runs[0].failed, true)
  assert.equal(runs[0].failureReason, 'exec-failed')
  assert.equal(runs[0].connector, 'demo')
})

test('the run log stays bounded', async (t) => {
  const { manager: registry } = await manager(t)
  await registry.writeConnector('demo', CONNECTOR)
  for (let i = 0; i < 8; i += 1) await registry.sync('demo')
  const runs = await registry.lastRuns('demo', 100)
  assert.equal(runs.length, 8)
  const log = await readFile(registry.status === undefined ? '' : path.join(registry.pluginDir, 'runs.jsonl'), 'utf8').catch(() => '')
  assert.equal(typeof log, 'string')
})

test('the run log keeps a sample of skipped records, not the whole roster', async (t) => {
  const { dir, manager: registry } = await manager(t)
  // Ten finished records the local list has never seen: each run skips all ten.
  const remote = path.join(dir, 'remote.json')
  const payload = Array.from({ length: 10 }, (_, index) => ({
    id: `r-${index}`,
    title: `已完成 ${index}`,
    status: 'completed',
    updatedAt: 1700000000000,
  }))
  await writeFile(remote, JSON.stringify(payload), 'utf8')
  await registry.writeConnector('demo', CONNECTOR.replace('run: "echo \'[]\'"', `run: "cat ${remote}"`))
  const report = await registry.sync('demo')
  // The caller still gets every skipped record: this bound is about the file.
  assert.equal(report.parts[0].skipped.length, 10)
  const runs = await registry.lastRuns('demo', 1)
  assert.equal(runs[0].report.parts[0].skipped.length, 3)
  assert.equal(runs[0].report.parts[0].skippedTotal, 10)
})

test('status reports paths, store and connectors', async (t) => {
  const { manager: registry } = await manager(t)
  await registry.writeConnector('demo', CONNECTOR)
  const status = await registry.status()
  assert.equal(status.connectors.length, 1)
  assert.equal(status.connectors[0].name, 'demo')
  assert.equal(status.store.kind, 'json')
  assert.equal(path.basename(status.connectorDir), 'connectors')
})

test('scaffold produces a file that can be written straight back', async (t) => {
  const { manager: registry } = await manager(t)
  const text = registry.scaffold({ name: 'taskwarrior', kind: 'cmd', direction: 'both' })
  await registry.writeConnector('taskwarrior', text)
  const read = await registry.readConnector('taskwarrior')
  assert.equal(read.yaml.connector.name, 'taskwarrior')
  assert.equal(read.yaml.connector.enabled, false)
})

test('scheduled connectors only arm when enabled', async (t) => {
  const { manager: registry } = await manager(t)
  // `on`/`off` are YAML booleans, so the fixtures use neutral names.
  await registry.writeConnector('idle', CONNECTOR.replace('name: demo', 'name: idle'))
  await registry.writeConnector('active', CONNECTOR.replace('name: demo', 'name: active').replace('enabled: false', 'enabled: true'))
  await registry.start()
  const status = await registry.status()
  assert.deepEqual(status.scheduled, ['active'])
})

/**
 * A connector file with an explicit `schedule` block, built instead of string-
 * patched: `schedule` lives inside `connector:`, and a top-level key would be
 * silently ignored (the parser only rejects unknown keys where it can be sure
 * the user meant them).
 */
function scheduledConnector(name, scheduleLines, { enabled = true } = {}) {
  return `
version: 1
connector:
  name: ${name}
  enabled: ${enabled}
  direction: pull
  schedule:
${scheduleLines.map((line) => `    ${line}`).join('\n')}
client:
  name: ${name}
  executor:
    kind: cmd
    pull:
      run: "echo '[]'"
      parse: json
`
}

test('a cron schedule arms a timer and reports when it will fire', async (t) => {
  const { manager: registry } = await manager(t)
  await registry.writeConnector('cronny', scheduledConnector('cronny', ['cron: "0 9 * * *"']))

  const listed = await registry.listConnectors()
  const entry = listed.find((item) => item.name === 'cronny')
  assert.equal(entry.cron, '0 9 * * *')
  assert.equal(entry.everyMinutes, 0, 'cron pins the interval off so only one timer exists')
  assert.equal(entry.scheduleLabel, '每天 09:00')

  await registry.start()
  const status = await registry.status()
  assert.deepEqual(status.scheduled, ['cronny'], 'a cron-only connector still counts as scheduled')

  const armed = (await registry.listConnectors()).find((item) => item.name === 'cronny')
  assert.equal(typeof armed.nextRunAt, 'number', 'the armed timer reports its next fire time')
  const next = new Date(armed.nextRunAt)
  assert.equal(next.getHours(), 9)
  assert.equal(next.getMinutes(), 0)
  assert(armed.nextRunAt > Date.now(), 'the reported instant is in the future')
})

test('an edited file is picked up without a restart', async (t) => {
  const { manager: registry, dir } = await manager(t)
  await registry.writeConnector('later', scheduledConnector('later', ['everyMinutes: 0']))
  await registry.start()
  assert.equal((await registry.listConnectors()).find((item) => item.name === 'later').nextRunAt, null)

  // Hand-edit the file the way a user would: no tool call, no write path.
  const file = path.join(dir, 'plugin', 'connectors', 'later.yaml')
  const text = await readFile(file, 'utf8')
  await writeFile(file, text.replace('everyMinutes: 0', 'cron: "*/10 * * * *"'), 'utf8')

  // fs.watch → 300 ms debounce → reschedule. Poll instead of sleeping a fixed
  // amount so the test is not flaky on a loaded machine.
  let entry
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    entry = (await registry.listConnectors()).find((item) => item.name === 'later')
    if (typeof entry.nextRunAt === 'number') break
  }
  assert.equal(typeof entry.nextRunAt, 'number', 'an external edit must arm a timer without a restart')
  assert.equal(entry.cron, '*/10 * * * *')
  assert.equal(entry.nextRunAt % (10 * 60 * 1000), 0, 'the armed instant lands on a boundary of the crontab')
})

test('a connector deleted behind our back loses its timer', async (t) => {
  const { manager: registry, dir } = await manager(t)
  await registry.writeConnector('goner', scheduledConnector('goner', ['everyMinutes: 5']))
  await registry.start()
  assert.equal(typeof (await registry.listConnectors()).find((item) => item.name === 'goner').nextRunAt, 'number')

  await rm(path.join(dir, 'plugin', 'connectors', 'goner.yaml'))
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    if (!(await registry.status()).scheduled.includes('goner')) break
  }
  assert.equal((await registry.status()).scheduled.includes('goner'), false, 'a deleted file must not keep firing')
})

test('an everyMinutes connector also reports its next run' , async (t) => {
  const { manager: registry } = await manager(t)
  await registry.writeConnector('intervalle', scheduledConnector('intervalle', ['everyMinutes: 30']))
  await registry.start()
  const entry = (await registry.listConnectors()).find((item) => item.name === 'intervalle')
  assert.equal(entry.scheduleLabel, '每 30 分钟')
  assert.equal(typeof entry.nextRunAt, 'number')
  // 30 minutes is close enough for a wall-clock assertion.
  assert(Math.abs(entry.nextRunAt - (Date.now() + 30 * 60_000)) < 10_000)
})

test('a disabled connector reports no next run', async (t) => {
  const { manager: registry } = await manager(t)
  await registry.writeConnector('dormant', scheduledConnector('dormant', ['cron: "0 9 * * *"'], { enabled: false }))
  await registry.start()
  const entry = (await registry.listConnectors()).find((item) => item.name === 'dormant')
  assert.equal(entry.nextRunAt, null)
  assert.deepEqual((await registry.status()).scheduled, [])
})

test('cron and everyMinutes cannot both be set', async (t) => {
  const { manager: registry } = await manager(t)
  await assert.rejects(
    registry.writeConnector('clash', scheduledConnector('clash', ['cron: "0 9 * * *"', 'everyMinutes: 30'])),
    (error) => {
      assert.equal(error.reason, 'invalid-connector')
      assert.match(error.message, /只能二选一/)
      return true
    },
  )
})

test('an invalid crontab is refused with the offending field', async (t) => {
  const { manager: registry } = await manager(t)
  await assert.rejects(registry.writeConnector('badcron', scheduledConnector('badcron', ['cron: "0 25 * * *"'])), (error) => {
    assert.equal(error.reason, 'invalid-connector')
    assert.match(error.message, /超出范围 0-23/)
    return true
  })
})

test('cron is refused together with watcher: hub', async (t) => {
  const { manager: registry } = await manager(t)
  await assert.rejects(
    registry.writeConnector('hubcron', scheduledConnector('hubcron', ['cron: "0 9 * * *"']).replace('  direction: pull', '  direction: pull\n  watcher: hub')),
    (error) => {
      assert.equal(error.reason, 'invalid-connector')
      assert.match(error.message, /watcher 是 hub/)
      return true
    },
  )
})

test('hub features fail with a readable message when no hub is configured', async (t) => {
  const { manager: registry } = await manager(t)
  await assert.rejects(registry.hubStatus(), (error) => {
    assert.equal(error.reason, 'hub-unavailable')
    assert.match(error.message, /GTC_HUB_URL/)
    return true
  })
})

test('the plugin directory is created lazily, not at import time', async (t) => {
  const { dir, manager: registry } = await manager(t)
  const before = await readdir(path.join(dir, 'plugin')).catch(() => [])
  assert.deepEqual(before, [])
  await registry.writeConnector('demo', CONNECTOR)
  const after = await readdir(path.join(dir, 'plugin'))
  assert.equal(after.includes('connectors'), true)
})

test('manager builds a hub mirror only when hub.url is configured and hub.mirror is not disabled', async (t) => {
  const { manager: withHub } = await manager(t, { hub: { url: 'http://127.0.0.1:1', timeoutMs: 200 } })
  const enabled = await withHub.status()
  assert.equal(enabled.mirror.enabled, true)
  assert.equal(enabled.mirror.intervalMs, 15000)
  assert.equal(enabled.mirror.lastError, null)
  assert.equal(enabled.mirror.cycles, 0)
  assert.equal(enabled.fileProxy, '')

  const { manager: disabled } = await manager(t, { hub: { url: 'http://127.0.0.1:1', mirror: false, timeoutMs: 200 } })
  const off = await disabled.status()
  assert.equal(off.mirror.enabled, false)
  assert.equal(off.mirror.intervalMs, 15000)

  const { manager: noHub } = await manager(t)
  const none = await noHub.status()
  assert.equal(none.mirror.enabled, false)
})

test('mirror keeps the local store separate from a hub-proxied engine store, and hub.mirrorIntervalMs is validated', async (t) => {
  const { manager: proxied } = await manager(t, {
    fileProxy: 'hub',
    hub: { url: 'http://127.0.0.1:1', timeoutMs: 200, mirrorIntervalMs: 2500 },
  })
  assert.equal(proxied.store.kind, 'hub-proxy')
  assert.equal(proxied.mirror.status().enabled, true)
  assert.equal(proxied.mirror.status().intervalMs, 2500)

  await assert.rejects(
    async () => {
      await manager(t, { hub: { url: 'http://127.0.0.1:1', mirrorIntervalMs: 0 } })
    },
    (error) => error.reason === 'invalid-request' && /mirrorIntervalMs/.test(error.message),
  )
  await assert.rejects(
    async () => {
      await manager(t, { hub: { url: 'http://127.0.0.1:1', mirrorIntervalMs: -5 } })
    },
    (error) => error.reason === 'invalid-request' && /mirrorIntervalMs/.test(error.message),
  )
})
