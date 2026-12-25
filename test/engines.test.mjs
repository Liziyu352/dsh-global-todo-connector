import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import test from 'node:test'

import semver from 'semver'

// Mirror the exact check DSH runs at boot (packages/boot/app-boot/src/
// plugin-compatibility.ts:52 — semver.satisfies with includePrerelease: true).
// If the declared range ever drifts from what is actually tested, a profile
// boot silently skips this plugin again and the todo chain goes dark.
const manifest = JSON.parse(
  readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'),
)
const range = manifest.engines.dsh

function satisfies(version) {
  return semver.satisfies(version, range, { includePrerelease: true })
}

test('engines.dsh accepts every dsh line this plugin was tested on', () => {
  assert.equal(satisfies('0.2.3'), true, 'the 0.2.x line the profile ran for weeks')
  assert.equal(satisfies('0.2.4-alpha.1'), true)
  assert.equal(satisfies('0.4.0-alpha.1'), true, 'the line the 2026-12-25 adaptation was verified on')
  assert.equal(satisfies('0.4.0'), true, '0.4.0 final must load without a range bump')
})

test('engines.dsh still refuses untested lines', () => {
  assert.equal(satisfies('0.3.5'), false, '0.3.x was never tested; keep it excluded')
  assert.equal(satisfies('0.5.0-0'), false, 'the next major line stays outside the claim')
})
