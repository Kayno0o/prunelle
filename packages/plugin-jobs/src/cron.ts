// 5-field cron parser and IANA timezone evaluator backed by Bun.cron.parse() and Intl.DateTimeFormat.

export interface ParsedCron {
  readonly expression: string
  readonly minutes: ReadonlySet<number>
  readonly hours: ReadonlySet<number>
  readonly dom: ReadonlySet<number>
  readonly months: ReadonlySet<number>
  readonly dow: ReadonlySet<number>
  readonly domRestricted: boolean
  readonly dowRestricted: boolean
}

export interface ZonedDateParts {
  readonly year: number
  readonly month: number
  readonly day: number
  readonly hour: number
  readonly minute: number
  readonly dow: number
}

const MINUTE_MS = 60_000
const MAX_DST_SHIFT_MS = 3 * 60 * MINUTE_MS
const DIGITS_RE = /^\d+$/
const WHITESPACE_RE = /\s+/

const MACROS: Readonly<Record<string, string>> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
}

const MONTH_NAMES: Readonly<Record<string, number>> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
}

const DOW_NAMES: Readonly<Record<string, number>> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
}

const WEEKDAY_SHORT_TO_DOW: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

const FORMATTERS = new Map<string, Intl.DateTimeFormat>()
const CANONICAL_CACHE = new WeakMap<ParsedCron, string>()

export function assertValidTimeZone(timeZone: string): void {
  if (typeof timeZone !== 'string' || timeZone.trim() === '')
    throw new RangeError('@prunellejs/jobs: invalid timeZone: pass a non-empty IANA timezone name such as "UTC" or "Europe/Paris".')
  if (FORMATTERS.has(timeZone))
    return
  try {
    // Reject non-IANA offset strings (e.g. "+02:00") that Intl accepts but Bun.cron.parse does not.
    Bun.cron.parse('* * * * *', 0, { tz: timeZone })
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    })
    FORMATTERS.set(timeZone, fmt)
  }
  catch {
    throw new RangeError(`@prunellejs/jobs: invalid IANA timeZone "${timeZone}": pass a valid IANA timezone such as "UTC" or "Europe/Paris".`)
  }
}

export function getZonedParts(tsMs: number, timeZone = 'UTC'): ZonedDateParts {
  let fmt = FORMATTERS.get(timeZone)
  if (fmt === undefined) {
    assertValidTimeZone(timeZone)
    fmt = FORMATTERS.get(timeZone)!
  }
  let year = 0
  let month = 1
  let day = 1
  let hour = 0
  let minute = 0
  let dow = 0
  for (const p of fmt.formatToParts(new Date(tsMs))) {
    switch (p.type) {
      case 'year':
        year = Number(p.value)
        break
      case 'month':
        month = Number(p.value)
        break
      case 'day':
        day = Number(p.value)
        break
      case 'hour':
        hour = Number(p.value) % 24
        break
      case 'minute':
        minute = Number(p.value)
        break
      case 'weekday':
        dow = WEEKDAY_SHORT_TO_DOW[p.value] ?? 0
        break
    }
  }
  return { year, month, day, hour, minute, dow }
}

interface FieldSpec {
  readonly label: string
  readonly min: number
  readonly max: number
  readonly names?: Readonly<Record<string, number>> | undefined
  readonly wrapSevenToZero?: boolean | undefined
}

function parseAtom(token: string, spec: FieldSpec, expr: string): number {
  const lowered = token.toLowerCase()
  if (spec.names !== undefined && Object.hasOwn(spec.names, lowered))
    return spec.names[lowered]!
  if (!DIGITS_RE.test(token))
    throw new RangeError(`@prunellejs/jobs: invalid cron expression "${expr}": unexpected ${spec.label} token "${token}".`)
  const n = Number(token)
  if (!Number.isInteger(n) || n < spec.min || n > spec.max)
    throw new RangeError(`@prunellejs/jobs: invalid cron expression "${expr}": ${spec.label} value ${n} is out of range ${spec.min}-${spec.max}.`)
  return n
}

function addRange(out: Set<number>, start: number, end: number, step: number, wrapSeven: boolean): void {
  for (let v = start; v <= end; v += step)
    out.add(wrapSeven && v === 7 ? 0 : v)
}

function parseFieldSegment(segment: string, spec: FieldSpec, expr: string, out: Set<number>): void {
  const slashParts = segment.split('/')
  if (slashParts.length > 2)
    throw new RangeError(`@prunellejs/jobs: invalid cron expression "${expr}": malformed ${spec.label} step "${segment}".`)

  const rangePart = slashParts[0]!
  let step = 1
  if (slashParts.length === 2) {
    const rawStep = slashParts[1]!
    if (!DIGITS_RE.test(rawStep) || Number(rawStep) < 1)
      throw new RangeError(`@prunellejs/jobs: invalid cron expression "${expr}": ${spec.label} step "${rawStep}" must be a positive integer.`)
    step = Number(rawStep)
  }

  const wrapSeven = spec.wrapSevenToZero === true
  const maxEnd = wrapSeven ? 6 : spec.max
  if (rangePart === '*') {
    addRange(out, spec.min, maxEnd, step, wrapSeven)
    return
  }

  const dashParts = rangePart.split('-')
  if (dashParts.length > 2)
    throw new RangeError(`@prunellejs/jobs: invalid cron expression "${expr}": malformed ${spec.label} range "${segment}".`)

  if (dashParts.length === 1) {
    const rawStart = parseAtom(dashParts[0]!, spec, expr)
    const start = wrapSeven && rawStart === 7 ? 0 : rawStart
    if (slashParts.length === 2)
      addRange(out, start, maxEnd, step, wrapSeven)
    else
      out.add(start)
    return
  }

  const start = parseAtom(dashParts[0]!, spec, expr)
  const end = parseAtom(dashParts[1]!, spec, expr)
  if (start > end)
    throw new RangeError(`@prunellejs/jobs: invalid cron expression "${expr}": ${spec.label} range "${rangePart}" has start > end.`)
  addRange(out, start, end, step, wrapSeven)
}

function parseField(raw: string, spec: FieldSpec, expr: string): Set<number> {
  if (raw.length === 0)
    throw new RangeError(`@prunellejs/jobs: invalid cron expression "${expr}": empty ${spec.label} field.`)
  const out = new Set<number>()
  for (const seg of raw.split(',')) {
    if (seg.length === 0)
      throw new RangeError(`@prunellejs/jobs: invalid cron expression "${expr}": empty segment in ${spec.label} field "${raw}".`)
    parseFieldSegment(seg, spec, expr, out)
  }
  return out
}

function toCanonicalExpression(schedule: ParsedCron): string {
  let cached = CANONICAL_CACHE.get(schedule)
  if (cached !== undefined)
    return cached
  const min = schedule.minutes.size === 60 ? '*' : [...schedule.minutes].join(',')
  const hour = schedule.hours.size === 24 ? '*' : [...schedule.hours].join(',')
  const dom = !schedule.domRestricted ? '*' : [...schedule.dom].join(',')
  const month = schedule.months.size === 12 ? '*' : [...schedule.months].join(',')
  const dow = !schedule.dowRestricted ? '*' : [...schedule.dow].join(',')
  cached = `${min} ${hour} ${dom} ${month} ${dow}`
  CANONICAL_CACHE.set(schedule, cached)
  return cached
}

export function parseCron(expression: string): ParsedCron {
  const trimmed = expression.trim()
  if (trimmed.length === 0)
    throw new RangeError('@prunellejs/jobs: invalid cron expression "": pass a 5-field cron expression ("minute hour dom month dow").')

  const expanded = MACROS[trimmed.toLowerCase()] ?? trimmed
  const fields = expanded.split(WHITESPACE_RE)
  if (fields.length !== 5)
    throw new RangeError(`@prunellejs/jobs: invalid cron expression "${expression}": expected 5 whitespace-separated fields (minute hour dom month dow), got ${fields.length}.`)

  const [minRaw, hourRaw, domRaw, monthRaw, dowRaw] = fields as [string, string, string, string, string]
  const minutes = parseField(minRaw, { label: 'minute', min: 0, max: 59 }, expression)
  const hours = parseField(hourRaw, { label: 'hour', min: 0, max: 23 }, expression)
  const dom = parseField(domRaw, { label: 'day-of-month', min: 1, max: 31 }, expression)
  const months = parseField(monthRaw, { label: 'month', min: 1, max: 12, names: MONTH_NAMES }, expression)
  const dow = parseField(dowRaw, { label: 'day-of-week', min: 0, max: 7, names: DOW_NAMES, wrapSevenToZero: true }, expression)

  const domRestricted = domRaw !== '*' && domRaw !== '*/1'
  const dowRestricted = dowRaw !== '*' && dowRaw !== '*/1'
  const parsed: ParsedCron = { expression, minutes, hours, dom, months, dow, domRestricted, dowRestricted }
  const canonical = toCanonicalExpression(parsed)

  if (Bun.cron.parse(canonical, 0, { tz: 'UTC' }) === null)
    throw new RangeError(`@prunellejs/jobs: invalid cron expression "${expression}": no calendar date matches day-of-month "${domRaw}" in month "${monthRaw}".`)

  return parsed
}

function isUtcZone(timeZone: string): boolean {
  return timeZone === 'UTC' || timeZone === 'Etc/UTC'
}

function wallMsFromParts(parts: ZonedDateParts): number {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute)
}

function offsetAt(minuteMs: number, timeZone: string): number {
  return wallMsFromParts(getZonedParts(minuteMs, timeZone)) - minuteMs
}

function matchesDay(schedule: ParsedCron, day: number, dow: number): boolean {
  const domOk = schedule.dom.has(day)
  const dowOk = schedule.dow.has(dow)
  return schedule.domRestricted && schedule.dowRestricted ? domOk || dowOk : domOk && dowOk
}

function matchesParts(schedule: ParsedCron, parts: ZonedDateParts): boolean {
  return schedule.minutes.has(parts.minute)
    && schedule.hours.has(parts.hour)
    && schedule.months.has(parts.month)
    && matchesDay(schedule, parts.day, parts.dow)
}

function matchesSpringGap(schedule: ParsedCron, transitionMs: number, timeZone: string): boolean {
  const currWall = wallMsFromParts(getZonedParts(transitionMs, timeZone))
  const prevWall = wallMsFromParts(getZonedParts(transitionMs - MINUTE_MS, timeZone))
  const gap = currWall - prevWall
  if (gap <= MINUTE_MS || gap > MAX_DST_SHIFT_MS + MINUTE_MS)
    return false
  for (let w = prevWall + MINUTE_MS; w < currWall; w += MINUTE_MS) {
    const d = new Date(w)
    if (
      schedule.minutes.has(d.getUTCMinutes())
      && schedule.hours.has(d.getUTCHours())
      && schedule.months.has(d.getUTCMonth() + 1)
      && matchesDay(schedule, d.getUTCDate(), d.getUTCDay())
    ) {
      return true
    }
  }
  return false
}

function findSpringTransition(loMs: number, hiMs: number, loOffset: number, timeZone: string): number {
  let lo = loMs
  let hi = hiMs
  while (hi - lo > MINUTE_MS) {
    const mid = floorToMinute(lo + Math.floor((hi - lo) / 2))
    if (offsetAt(mid, timeZone) > loOffset)
      hi = mid
    else
      lo = mid
  }
  return hi
}

// Bun.cron.parse handles calendar search, POSIX DOM/DOW OR, and autumn fall-back repeats natively;
// on a spring-forward gap it shifts missing times by the gap duration, whereas @prunellejs/jobs fires fixed-hour schedules at the first valid instant after the gap and skips missing minutes for wildcard-hour schedules.
function findNextTick(schedule: ParsedCron, afterMs: number, timeZone: string, targetMs?: number): number | null {
  const expr = toCanonicalExpression(schedule)
  let cursor = floorToMinute(afterMs)

  for (let guard = 0; guard < 4; guard++) {
    const next = Bun.cron.parse(expr, cursor, { tz: timeZone })
    if (next === null)
      return null
    const t = next.getTime()
    if (targetMs !== undefined && t > targetMs + MAX_DST_SHIFT_MS)
      return null
    if (isUtcZone(timeZone))
      return t
    if (targetMs !== undefined && t === targetMs && schedule.hours.size < 24)
      return t

    const windowStart = Math.max(cursor, t - MAX_DST_SHIFT_MS)
    const startOffset = offsetAt(windowStart, timeZone)
    if (offsetAt(t, timeZone) > startOffset) {
      const transition = findSpringTransition(windowStart, t, startOffset, timeZone)
      if (schedule.hours.size < 24) {
        if (matchesSpringGap(schedule, transition, timeZone))
          return transition
      }
      else {
        if (matchesParts(schedule, getZonedParts(transition, timeZone)))
          return transition
        cursor = transition
        continue
      }
    }
    return t
  }

  return null
}

export function matchesCron(schedule: ParsedCron, tsMs: number, timeZone = 'UTC'): boolean {
  assertValidTimeZone(timeZone)
  const minuteMs = floorToMinute(tsMs)
  return findNextTick(schedule, minuteMs - MINUTE_MS, timeZone, minuteMs) === minuteMs
}

export function nextCronTick(schedule: ParsedCron, afterMs: number, timeZone = 'UTC'): number {
  assertValidTimeZone(timeZone)
  const tick = findNextTick(schedule, afterMs, timeZone)
  if (tick === null)
    throw new RangeError(`@prunellejs/jobs: cron expression "${schedule.expression}" has no matching tick within 8 years in timeZone "${timeZone}".`)
  return tick
}

export function floorToMinute(tsMs: number): number {
  return Math.floor(tsMs / MINUTE_MS) * MINUTE_MS
}
