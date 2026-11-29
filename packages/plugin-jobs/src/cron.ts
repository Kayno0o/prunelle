// Zero-dependency 5-field cron parser and IANA timezone evaluator backed by Intl.DateTimeFormat.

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

const MAX_DAYS_IN_MONTH: Readonly<Record<number, number>> = {
  1: 31,
  2: 29,
  3: 31,
  4: 30,
  5: 31,
  6: 30,
  7: 31,
  8: 31,
  9: 30,
  10: 31,
  11: 30,
  12: 31,
}

const FORMATTERS = new Map<string, Intl.DateTimeFormat>()

export function assertValidTimeZone(timeZone: string): void {
  if (typeof timeZone !== 'string' || timeZone.trim() === '')
    throw new RangeError('@prunellejs/jobs: invalid timeZone: pass a non-empty IANA timezone name such as "UTC" or "Europe/Paris".')
  if (FORMATTERS.has(timeZone))
    return
  try {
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

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = FORMATTERS.get(timeZone)
  if (fmt === undefined) {
    assertValidTimeZone(timeZone)
    fmt = FORMATTERS.get(timeZone)!
  }
  return fmt
}

export function getZonedParts(tsMs: number, timeZone = 'UTC'): ZonedDateParts {
  const parts = getFormatter(timeZone).formatToParts(new Date(tsMs))
  let year = 0
  let month = 1
  let day = 1
  let hour = 0
  let minute = 0
  let dow = 0
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!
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
  if (!/^\d+$/.test(token))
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
    if (!/^\d+$/.test(rawStep) || Number(rawStep) < 1)
      throw new RangeError(`@prunellejs/jobs: invalid cron expression "${expr}": ${spec.label} step "${rawStep}" must be a positive integer.`)
    step = Number(rawStep)
  }

  const wrapSeven = spec.wrapSevenToZero === true
  if (rangePart === '*') {
    const end = wrapSeven ? 6 : spec.max
    addRange(out, spec.min, end, step, wrapSeven)
    return
  }

  const dashParts = rangePart.split('-')
  if (dashParts.length > 2)
    throw new RangeError(`@prunellejs/jobs: invalid cron expression "${expr}": malformed ${spec.label} range "${segment}".`)

  if (dashParts.length === 1) {
    const rawStart = parseAtom(dashParts[0]!, spec, expr)
    const start = wrapSeven && rawStart === 7 ? 0 : rawStart
    if (slashParts.length === 2) {
      const end = wrapSeven ? 6 : spec.max
      addRange(out, start, end, step, wrapSeven)
    }
    else {
      out.add(start)
    }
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
  const segments = raw.split(',')
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!
    if (seg.length === 0)
      throw new RangeError(`@prunellejs/jobs: invalid cron expression "${expr}": empty segment in ${spec.label} field "${raw}".`)
    parseFieldSegment(seg, spec, expr, out)
  }
  return out
}

function hasReachableMonthDay(months: ReadonlySet<number>, dom: ReadonlySet<number>): boolean {
  for (const m of months) {
    const maxDay = MAX_DAYS_IN_MONTH[m] ?? 31
    for (const d of dom) {
      if (d <= maxDay)
        return true
    }
  }
  return false
}

export function parseCron(expression: string): ParsedCron {
  const trimmed = expression.trim()
  if (trimmed.length === 0)
    throw new RangeError('@prunellejs/jobs: invalid cron expression "": pass a 5-field cron expression ("minute hour dom month dow").')

  const expanded = MACROS[trimmed.toLowerCase()] ?? trimmed
  const fields = expanded.split(/\s+/)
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

  if (!dowRestricted && !hasReachableMonthDay(months, dom))
    throw new RangeError(`@prunellejs/jobs: invalid cron expression "${expression}": no calendar date matches day-of-month "${domRaw}" in month "${monthRaw}".`)

  return { expression, minutes, hours, dom, months, dow, domRestricted, dowRestricted }
}

function matchesDay(schedule: ParsedCron, day: number, dow: number): boolean {
  const domOk = schedule.dom.has(day)
  const dowOk = schedule.dow.has(dow)
  if (schedule.domRestricted && schedule.dowRestricted)
    return domOk || dowOk
  return domOk && dowOk
}

const MINUTE_MS = 60_000
const MAX_DST_SHIFT_MS = 3 * 60 * MINUTE_MS
const MAX_SEARCH_SPAN_MS = 5 * 366 * 24 * 60 * MINUTE_MS

function isUtcZone(timeZone: string): boolean {
  return timeZone === 'UTC' || timeZone === 'Etc/UTC'
}

function wallMsFromParts(parts: ZonedDateParts): number {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute)
}

function offsetAt(minuteMs: number, timeZone: string): number {
  return wallMsFromParts(getZonedParts(minuteMs, timeZone)) - minuteMs
}

function matchesParts(schedule: ParsedCron, parts: ZonedDateParts): boolean {
  return schedule.minutes.has(parts.minute)
    && schedule.hours.has(parts.hour)
    && schedule.months.has(parts.month)
    && matchesDay(schedule, parts.day, parts.dow)
}

/** True when `minuteMs` is the first valid instant after a spring-forward jump whose skipped wall-clock minutes match `schedule`. */
function matchesSpringGap(schedule: ParsedCron, minuteMs: number, parts: ZonedDateParts, timeZone: string): boolean {
  const currWall = wallMsFromParts(parts)
  const prevWall = wallMsFromParts(getZonedParts(minuteMs - MINUTE_MS, timeZone))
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

/** True when `minuteMs` is the second (fall-back) occurrence of an ambiguous local wall-clock minute. */
function isRepeatedWallMinute(minuteMs: number, parts: ZonedDateParts, timeZone: string): boolean {
  const currWall = wallMsFromParts(parts)
  const currOffset = currWall - minuteMs
  const probeOffset = offsetAt(minuteMs - MAX_DST_SHIFT_MS, timeZone)
  if (probeOffset <= currOffset)
    return false
  const shift = probeOffset - currOffset
  return wallMsFromParts(getZonedParts(minuteMs - shift, timeZone)) === currWall
}

/** Binary-searches `(loMs, hiMs]` for the first UTC minute whose timezone offset is strictly greater than `loOffset`. */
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

export function matchesCron(schedule: ParsedCron, tsMs: number, timeZone = 'UTC'): boolean {
  const minuteMs = floorToMinute(tsMs)
  const parts = getZonedParts(minuteMs, timeZone)
  const direct = matchesParts(schedule, parts)

  // Wildcard-hour schedules (e.g. `0 * * * *`, `*/15 * * * *`) run on every matching local clock tick (once per real hour across DST).
  if (isUtcZone(timeZone) || schedule.hours.size === 24)
    return direct

  if (direct)
    return !isRepeatedWallMinute(minuteMs, parts, timeZone)

  return matchesSpringGap(schedule, minuteMs, parts, timeZone)
}

function advanceCursor(
  cursor: number,
  currOffset: number,
  step: number,
  timeZone: string,
  utc: boolean,
): { cursor: number, prevOffset: number } {
  const next = cursor + step
  if (!utc && step > MINUTE_MS) {
    const nextOffset = offsetAt(next, timeZone)
    if (nextOffset > currOffset) {
      const transition = findSpringTransition(cursor, next, currOffset, timeZone)
      return { cursor: transition, prevOffset: offsetAt(transition - MINUTE_MS, timeZone) }
    }
    return { cursor: next, prevOffset: nextOffset }
  }
  return { cursor: next, prevOffset: currOffset }
}

/** Computes the next exact minute boundary (UTC epoch ms) strictly after `afterMs` matching `schedule` in `timeZone`. */
export function nextCronTick(schedule: ParsedCron, afterMs: number, timeZone = 'UTC'): number {
  assertValidTimeZone(timeZone)
  let cursor = (Math.floor(afterMs / MINUTE_MS) + 1) * MINUTE_MS
  const limit = cursor + MAX_SEARCH_SPAN_MS
  const utc = isUtcZone(timeZone)
  const dstAware = !utc && schedule.hours.size < 24
  let prevOffset = utc ? 0 : offsetAt(cursor - MINUTE_MS, timeZone)

  while (cursor <= limit) {
    const parts = getZonedParts(cursor, timeZone)
    const currOffset = utc ? 0 : wallMsFromParts(parts) - cursor

    if (dstAware && currOffset > prevOffset && matchesSpringGap(schedule, cursor, parts, timeZone))
      return cursor

    if (!schedule.months.has(parts.month) || !matchesDay(schedule, parts.day, parts.dow)) {
      const step = parts.hour < 21
        ? (21 - parts.hour) * 60 * MINUTE_MS
        : Math.min(30, 60 - parts.minute) * MINUTE_MS
      const adv = advanceCursor(cursor, currOffset, step, timeZone, utc)
      cursor = adv.cursor
      prevOffset = adv.prevOffset
      continue
    }
    if (!schedule.hours.has(parts.hour)) {
      const step = Math.min(30, 60 - parts.minute) * MINUTE_MS
      const adv = advanceCursor(cursor, currOffset, step, timeZone, utc)
      cursor = adv.cursor
      prevOffset = adv.prevOffset
      continue
    }
    if (!schedule.minutes.has(parts.minute)) {
      prevOffset = currOffset
      cursor += MINUTE_MS
      continue
    }
    if (dstAware && isRepeatedWallMinute(cursor, parts, timeZone)) {
      prevOffset = currOffset
      cursor += MINUTE_MS
      continue
    }
    return cursor
  }

  throw new RangeError(`@prunellejs/jobs: cron expression "${schedule.expression}" has no matching tick within 5 years in timeZone "${timeZone}".`)
}

export function floorToMinute(tsMs: number): number {
  return Math.floor(tsMs / MINUTE_MS) * MINUTE_MS
}
