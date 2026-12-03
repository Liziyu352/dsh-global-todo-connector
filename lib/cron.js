/**
 * Minimal, dependency-free crontab parser.
 *
 * ## Why hand-rolled
 *
 * The plugin ships zero runtime dependencies (see `docs/ARCHITECTURE.md`), and a
 * connector file must stay readable by anyone who has never touched this repo.
 * A full cron implementation would be one more thing to audit, so this file
 * supports exactly the five-field syntax people already know:
 *
 *     ┌─ minute       0-59
 *     │ ┌─ hour       0-23
 *     │ │ ┌─ day-of-month 1-31
 *     │ │ │ ┌─ month    1-12 (names jan…dec)
 *     │ │ │ │ ┌─ day-of-week 0-7 (0 and 7 = sunday; names sun…sat)
 *     │ │ │ │ │
 *     * * * * *
 *
 * Each field accepts `*`, a number, a range `a-b`, a step `* / n` or `a-b/n`,
 * and comma-separated lists of those. `@hourly` / `@daily` / `@weekly` /
 * `@monthly` shorthands are accepted.
 *
 * ## What is NOT supported (deliberately, and loudly)
 *
 * - `@reboot` — there is no reboot in a DSH session; an "every boot" run is what
 *   `schedule.onBoot` already does.
 * - seconds (a sixth field) — the scheduler wakes at most once a minute anyway.
 * - `L`, `W`, `#` (Quartz extensions) — they have no consensus meaning and
 *   silently accepting them would schedule something the user did not ask for.
 * - `TZ=` prefixes, `%` stdin redirection.
 *
 * ## The day-of-month / day-of-week union rule
 *
 * Real cron (Vixie cron, and every systemd `OnCalendar=` clone) treats dom and
 * dow as a UNION when both are restricted, not an intersection: `0 0 1 * 1`
 * means "the 1st of the month OR every Monday". Getting this backwards is the
 * classic cron bug, so `matchesDay` implements the documented rule and the tests
 * pin it.
 */

const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const DOW_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

const SHORTHANDS = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
}

/** Cron expressions are minute-granular; the scheduler never needs sub-minute precision. */
export const MINUTE_MS = 60 * 1000

function fail(message, field) {
  const error = new Error(message)
  error.code = 'invalid-cron'
  error.field = field
  return error
}

function parseValue(token, { min, max, names, field }) {
  const text = token.trim().toLowerCase()
  if (text === '') throw fail(`${field}：出现了空的取值范围（多余的逗号？）`, field)
  if (names !== undefined) {
    const index = names.indexOf(text)
    if (index >= 0) return names === MONTH_NAMES ? index + 1 : index
  }
  if (!/^\d+$/.test(text)) throw fail(`${field}：看不懂 "${token}"，只能是数字、范围 a-b、步进 /n 或 *`, field)
  const value = Number(text)
  if (value < min || value > max) throw fail(`${field}：${value} 超出范围 ${min}-${max}`, field)
  return value
}

/**
 * Parse one field into a sorted unique number array.
 *
 * @param {string} source raw field text
 * @param {{ min: number, max: number, names?: string[], field: string, sundayIsSeven?: boolean }} spec
 * @returns {{ values: number[], wildcard: boolean }}
 */
function parseField(source, spec) {
  const { min, max, field } = spec
  const text = source.trim()
  if (text === '') throw fail(`${field}：不能为空`, field)
  const wildcard = text === '*' || text === '?'
  const values = new Set()

  for (const part of text.split(',')) {
    const chunk = part.trim()
    if (chunk === '') throw fail(`${field}：出现了空的取值范围（多余的逗号？）`, field)

    // Split off the step first: `*/5`, `1-30/2`, `10/5`.
    const slash = chunk.indexOf('/')
    const rangeText = slash >= 0 ? chunk.slice(0, slash) : chunk
    const stepText = slash >= 0 ? chunk.slice(slash + 1) : ''

    let step = 1
    if (slash >= 0) {
      if (!/^\d+$/.test(stepText)) throw fail(`${field}："${chunk}" 的步进必须是正整数，例如 */5`, field)
      step = Number(stepText)
      if (step <= 0) throw fail(`${field}：步进必须大于 0`, field)
    }

    let from
    let to
    if (rangeText === '*' || rangeText === '?') {
      from = min
      to = max
    } else {
      const dash = rangeText.indexOf('-')
      if (dash > 0) {
        from = parseValue(rangeText.slice(0, dash), spec)
        to = parseValue(rangeText.slice(dash + 1), spec)
        if (from > to) throw fail(`${field}：范围 ${rangeText} 的起点大于终点`, field)
      } else {
        from = parseValue(rangeText, spec)
        // A bare `5/15` means "from 5 to the end, every 15" — the same reading
        // Vixie cron uses.
        to = slash >= 0 ? max : from
      }
    }

    for (let value = from; value <= to; value += step) {
      // Day-of-week accepts 7 as a synonym for Sunday; normalise so callers only
      // ever compare against 0.
      values.add(spec.sundayIsSeven === true && value === 7 ? 0 : value)
    }
  }

  return { values: [...values].sort((a, b) => a - b), wildcard }
}

/**
 * Parse a crontab expression.
 *
 * @param {string} expression five fields, or one of the `@shorthand` words
 * @returns {{
 *   expression: string,
 *   minutes: number[], hours: number[], daysOfMonth: number[], months: number[], daysOfWeek: number[],
 *   domRestricted: boolean, dowRestricted: boolean,
 *   matches(parts: { minute: number, hour: number, day: number, month: number, weekday: number }): boolean,
 *   next(after: number, now?: number): number,
 * }}
 */
export function parseCron(expression) {
  if (typeof expression !== 'string') throw fail('crontab 表达式必须是字符串', 'cron')
  const trimmed = expression.trim()
  if (trimmed === '') throw fail('crontab 表达式不能为空', 'cron')

  const shorthand = SHORTHANDS[trimmed.toLowerCase()]
  const body = shorthand ?? trimmed
  const fields = body.split(/\s+/)
  if (fields.length !== 5) {
    throw fail(
      `crontab 需要 5 个字段（分 时 日 月 周），现在是 ${fields.length} 个。` +
        `不支持秒字段、@reboot、L/W/# 等扩展语法${shorthand === undefined ? '' : `（${trimmed} 已展开为 ${shorthand}）`}`,
      'cron',
    )
  }

  const minute = parseField(fields[0], { min: 0, max: 59, field: '分钟' })
  const hour = parseField(fields[1], { min: 0, max: 23, field: '小时' })
  const dom = parseField(fields[2], { min: 1, max: 31, field: '日' })
  const month = parseField(fields[3], { min: 1, max: 12, names: MONTH_NAMES, field: '月' })
  const dow = parseField(fields[4], { min: 0, max: 7, names: DOW_NAMES, field: '周', sundayIsSeven: true })

  /**
   * The union rule: when neither dom nor dow is a wildcard, a day matches if
   * EITHER one matches. When exactly one is restricted, only that one decides.
   */
  const matchesDay = (day, weekday) => {
    const domOk = dom.values.includes(day)
    const dowOk = dow.values.includes(weekday)
    if (dom.wildcard && dow.wildcard) return true
    if (dom.wildcard) return dowOk
    if (dow.wildcard) return domOk
    return domOk || dowOk
  }

  const matches = (parts) =>
    minute.values.includes(parts.minute) &&
    hour.values.includes(parts.hour) &&
    month.values.includes(parts.month) &&
    matchesDay(parts.day, parts.weekday)

  /**
   * Next firing time strictly after `after`, in local time.
   *
   * The search walks minute by minute but skips whole days when the date cannot
   * match, so the worst case is ~4 years of month iteration rather than 2M
   * minutes. Returns `null` when nothing fires inside five years — that is how a
   * `0 0 31 2 *` (30 February) is reported instead of hanging.
   */
  const next = (after) => {
    const start = new Date(Math.floor(after / MINUTE_MS) * MINUTE_MS + MINUTE_MS)
    const limit = after + 5 * 366 * 24 * 60 * MINUTE_MS
    let cursor = start
    while (cursor.getTime() <= limit) {
      if (!month.values.includes(cursor.getMonth() + 1)) {
        // Jump to the first minute of the next month.
        cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1, 0, 0, 0, 0)
        continue
      }
      if (!matchesDay(cursor.getDate(), cursor.getDay())) {
        cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + 1, 0, 0, 0, 0)
        continue
      }
      if (!hour.values.includes(cursor.getHours())) {
        cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate(), cursor.getHours() + 1, 0, 0, 0)
        continue
      }
      if (!minute.values.includes(cursor.getMinutes())) {
        cursor = new Date(cursor.getTime() + MINUTE_MS)
        continue
      }
      return cursor.getTime()
    }
    return null
  }

  return {
    expression: trimmed,
    minutes: minute.values,
    hours: hour.values,
    daysOfMonth: dom.values,
    months: month.values,
    daysOfWeek: dow.values,
    domRestricted: !dom.wildcard,
    dowRestricted: !dow.wildcard,
    matches,
    next,
  }
}

/**
 * Human-readable summary used by the status page and the run log.
 *
 * @param {string} expression
 * @returns {string} the expression itself when it cannot be parsed
 */
export function describeCron(expression) {
  try {
    const cron = parseCron(expression)
    if (cron.expression === '0 * * * *') return '每小时整点'
    const [m, h, dom, mon, dow] = cron.expression.split(/\s+/)
    const everyDay = dom === '*' && mon === '*' && dow === '*'
    // The shapes people actually write for "run often" come first: a step in
    // either field has to be described as a step, not stringified into
    // "每天 */6:30".
    if (everyDay) {
      const minuteStep = /^\*\/(\d+)$/.exec(m)
      if (minuteStep !== null && h === '*') return `每 ${minuteStep[1]} 分钟`
      const hourStep = /^\*\/(\d+)$/.exec(h)
      if (hourStep !== null && /^\d+$/.test(m)) return `每 ${hourStep[1]} 小时的第 ${m} 分钟`
      if (h === '*' && /^\d+$/.test(m)) return `每小时的第 ${m} 分钟`
    }
    if (h !== '*' && m !== '*' && everyDay) {
      return `每天 ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
    }
    return cron.expression
  } catch {
    return String(expression)
  }
}
