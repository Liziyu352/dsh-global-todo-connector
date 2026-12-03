import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCron, describeCron, MINUTE_MS } from '../lib/cron.js'

const at = (iso) => Date.parse(iso)

test('parses five fields and exposes the normalised expression', () => {
  const cron = parseCron('*/15 9-17 * * 1-5')
  assert.equal(cron.expression, '*/15 9-17 * * 1-5')
  assert.deepEqual(cron.minutes, [0, 15, 30, 45])
  assert.deepEqual(cron.hours, [9, 10, 11, 12, 13, 14, 15, 16, 17])
  assert.deepEqual(cron.daysOfWeek, [1, 2, 3, 4, 5])
  assert.deepEqual(cron.daysOfMonth, Array.from({ length: 31 }, (_, index) => index + 1))
  assert.equal(cron.domRestricted, false)
  assert.equal(cron.dowRestricted, true)
})

test('accepts shorthands, names and the sunday-seven synonym', () => {
  assert.deepEqual(parseCron('@hourly').minutes, [0])
  assert.deepEqual(parseCron('@daily').hours, [0])
  assert.deepEqual(parseCron('0 0 * jan mon').months, [1])
  assert.deepEqual(parseCron('0 0 * jan mon').daysOfWeek, [1])
  assert.deepEqual(parseCron('0 0 * * 7').daysOfWeek, [0], '7 folds onto Sunday')
  assert.deepEqual(parseCron('0 0 * * sun').daysOfWeek, [0])
})

test('a bare step means "from value to the end"', () => {
  assert.deepEqual(parseCron('5/15 * * * *').minutes, [5, 20, 35, 50])
  assert.deepEqual(parseCron('* * * * *').minutes.length, 60)
})

test('rejects what it deliberately does not support, with a reason', () => {
  assert.throws(() => parseCron('@reboot'), /5 个字段|不支持/)
  assert.throws(() => parseCron('0 0 * * * *'), /5 个字段/)
  assert.throws(() => parseCron('60 * * * *'), /超出范围 0-59/)
  assert.throws(() => parseCron('* 24 * * *'), /超出范围 0-23/)
  assert.throws(() => parseCron('0 0 L * *'), /只能是小写|看不懂|数字/)
  assert.throws(() => parseCron('0 0 * * 1#2'), /看不懂|数字/)
  assert.throws(() => parseCron('5-1 * * * *'), /起点大于终点/)
  assert.throws(() => parseCron('*/0 * * * *'), /步进必须大于 0/)
  assert.throws(() => parseCron('1,,2 * * * *'), /空的取值范围/)
  assert.throws(() => parseCron(''), /不能为空/)
  assert.throws(() => parseCron(42), /必须是字符串/)
})

test('next() fires on the next matching minute, never the current one', () => {
  const cron = parseCron('30 9 * * *')
  const from = at('2026-11-29T09:29:00')
  // Cron is wall-clock local time, so assert with local getters rather than
  // toISOString() (which would shift by the machine's UTC offset).
  const hit = new Date(cron.next(from))
  assert.equal(hit.getHours(), 9)
  assert.equal(hit.getMinutes(), 30)
  // already past today's slot -> tomorrow
  const after = at('2026-11-29T09:31:00')
  const nextDay = new Date(cron.next(after))
  assert.equal(nextDay.getDate(), 30)
  assert.equal(nextDay.getHours(), 9)
  assert.equal(nextDay.getMinutes(), 30)
})

test('next() rolls over month, year and honours leap years', () => {
  const monthly = parseCron('0 0 1 * *')
  const from = at('2026-12-15T00:00:00')
  const next = new Date(monthly.next(from))
  assert.equal(next.getFullYear(), 2027)
  assert.equal(next.getMonth(), 0, 'January')
  assert.equal(next.getDate(), 1)

  const leap = parseCron('0 0 29 2 *')
  const afterFeb = at('2026-03-01T00:00:00')
  const nextLeap = new Date(leap.next(afterFeb))
  assert.equal(nextLeap.getFullYear(), 2028, '2028 is the next leap year')
  assert.equal(nextLeap.getDate(), 29)
})

test('day-of-month and day-of-week are a union, not an intersection', () => {
  // "the 1st of the month OR every Monday" — the classic Vixie cron rule.
  const cron = parseCron('0 0 1 * 1')
  assert.equal(cron.domRestricted, true)
  assert.equal(cron.dowRestricted, true)
  // 2026-12-01 is a Tuesday -> matches via dom.
  assert.equal(cron.matches({ minute: 0, hour: 0, day: 1, month: 12, weekday: 2 }), true)
  // 2026-12-07 is a Monday -> matches via dow.
  assert.equal(cron.matches({ minute: 0, hour: 0, day: 7, month: 12, weekday: 1 }), true)
  // 2026-12-08 is a Tuesday, neither -> no match.
  assert.equal(cron.matches({ minute: 0, hour: 0, day: 8, month: 12, weekday: 2 }), false)
})

test('a single restricted day field decides alone', () => {
  const onlyMonday = parseCron('0 0 * * 1')
  assert.equal(onlyMonday.matches({ minute: 0, hour: 0, day: 15, month: 12, weekday: 1 }), true)
  assert.equal(onlyMonday.matches({ minute: 0, hour: 0, day: 15, month: 12, weekday: 2 }), false)

  const onlyFirst = parseCron('0 0 1 * *')
  assert.equal(onlyFirst.matches({ minute: 0, hour: 0, day: 1, month: 12, weekday: 3 }), true)
  assert.equal(onlyFirst.matches({ minute: 0, hour: 0, day: 2, month: 12, weekday: 3 }), false)
})

test('an impossible date returns null instead of looping forever', () => {
  const impossible = parseCron('0 0 30 2 *')
  assert.equal(impossible.next(Date.now()), null)
})

test('next() lands on a minute boundary', () => {
  const cron = parseCron('* * * * *')
  const from = Date.now()
  const next = cron.next(from)
  assert.equal(next % MINUTE_MS, 0)
  assert(next > from)
})

test('describeCron renders the common shapes and echoes anything else', () => {
  assert.equal(describeCron('0 * * * *'), '每小时整点')
  assert.equal(describeCron('30 9 * * *'), '每天 09:30')
  assert.equal(describeCron('*/5 * * * *'), '每 5 分钟')
  assert.equal(describeCron('30 */6 * * *'), '每 6 小时的第 30 分钟')
  assert.equal(describeCron('15 * * * *'), '每小时的第 15 分钟')
  // Day restrictions have no Chinese phrasing worth inventing; echo the source
  // so the user can still read what they typed.
  assert.equal(describeCron('0 9 * * 1-5'), '0 9 * * 1-5')
  assert.equal(describeCron('nonsense'), 'nonsense')
})
