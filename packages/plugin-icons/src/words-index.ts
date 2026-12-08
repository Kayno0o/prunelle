// Compact per-set word index: distinct words sorted by UTF-16 code units and packed into one string, with posting lists in typed arrays (#517).
import { stem } from './name-words'
import { distanceSlice, MOST, SHORTEST_COMPLETED, SHORTEST_RESPELLED, TWO_EDITS_FROM } from './spelling'
import { tableCompletions, tableRespellings } from './table'

export type Places = Uint16Array | Uint32Array
export type Parts = Uint8Array | Uint16Array

// Word `id` sits in `text.slice(offsets[id], offsets[id + 1])`, and the places of the names holding it sit in `holders` from `starts[id]` up to `starts[id + 1]`, in the set's order.
export interface Words {
  text: string
  offsets: Places
  starts: Places
  holders: Places
}

export interface WordIndex {
  byWord: Words
  // How many parts each name has, by its place in the set.
  parts: Parts
}

const UINT8_MAX = 0xFF
const UINT16_MAX = 0xFFFF
// `stem` trims at most 7 characters (`ies` -> `y`, `s`, `ing`, doubled consonant, `e`), so no longer candidate can share a stem.
const MAX_STEM_GROWTH = 7

export function isLowerAlphaNum(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57)
}

function normalizeName(name: string): string {
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i)
    if ((code >= 65 && code <= 90) || code >= 128)
      return name.toLowerCase()
  }

  return name
}

function placesArray(length: number, maxValue: number): Places {
  return maxValue <= UINT16_MAX ? new Uint16Array(length) : new Uint32Array(length)
}

export function buildWordIndex(names: readonly string[]): WordIndex {
  const rawWords: string[] = []
  const ids = new Map<string, number>()
  const counts: number[] = []
  const lastAt: number[] = []
  const pairWord: number[] = []
  const pairAt: number[] = []
  let parts: Parts = new Uint8Array(names.length)

  for (let at = 0; at < names.length; at++) {
    const lower = normalizeName(names[at]!)
    const len = lower.length
    let partCount = 0
    let i = 0

    while (i < len) {
      if (!isLowerAlphaNum(lower.charCodeAt(i))) {
        i++
        continue
      }

      const start = i
      let hasLetter = false
      while (i < len) {
        const ch = lower.charCodeAt(i)
        if (!isLowerAlphaNum(ch))
          break
        if (ch >= 97)
          hasLetter = true
        i++
      }

      partCount++
      if (!hasLetter)
        continue

      const word = lower.slice(start, i)
      let id = ids.get(word)

      if (id === undefined) {
        id = rawWords.length
        rawWords.push(word)
        ids.set(word, id)
        counts.push(0)
        lastAt.push(-1)
      }

      if (lastAt[id] !== at) {
        lastAt[id] = at
        counts[id]!++
        pairWord.push(id)
        pairAt.push(at)
      }
    }

    if (partCount > UINT8_MAX && parts instanceof Uint8Array) {
      const wide = new Uint16Array(names.length)
      wide.set(parts)
      parts = wide
    }
    parts[at] = partCount
  }

  return { byWord: packWords(rawWords, counts, pairWord, pairAt, names.length), parts }
}

// Sorts the vocabulary by UTF-16 code units and scatters each word's icon places into one flat typed array in set order.
function packWords(rawWords: string[], counts: number[], pairWord: number[], pairAt: number[], nameCount: number): Words {
  const wordCount = rawWords.length
  const pairCount = pairWord.length
  const order = Array.from({ length: wordCount }, (_, i) => i)

  order.sort((a, b) => rawWords[a]! < rawWords[b]! ? -1 : 1)

  const remap = new Uint32Array(wordCount)
  let textLen = 0
  for (let i = 0; i < wordCount; i++)
    textLen += rawWords[i]!.length

  const sorted = Array.from<string>({ length: wordCount })
  const offsets = placesArray(wordCount + 1, textLen)
  const starts = placesArray(wordCount + 1, pairCount)
  const cursor = new Uint32Array(wordCount)
  let textPos = 0
  let holderPos = 0

  for (let i = 0; i < wordCount; i++) {
    const oldId = order[i]!
    const word = rawWords[oldId]!

    remap[oldId] = i
    sorted[i] = word
    offsets[i] = textPos
    textPos += word.length
    starts[i] = holderPos
    cursor[i] = holderPos
    holderPos += counts[oldId]!
  }

  offsets[wordCount] = textPos
  starts[wordCount] = holderPos

  const holders = placesArray(pairCount, nameCount > 0 ? nameCount - 1 : 0)

  for (let i = 0; i < pairCount; i++) {
    const newId = remap[pairWord[i]!]!
    holders[cursor[newId]!++] = pairAt[i]!
  }

  return { text: sorted.join(''), offsets, starts, holders }
}

function compareWordSlice(text: string, tStart: number, tEnd: number, word: string, wStart: number, wEnd: number): number {
  const tLen = tEnd - tStart
  const wLen = wEnd - wStart
  const min = tLen < wLen ? tLen : wLen

  for (let i = 0; i < min; i++) {
    const diff = text.charCodeAt(tStart + i) - word.charCodeAt(wStart + i)
    if (diff !== 0)
      return diff
  }

  return tLen - wLen
}

export function wordId(words: Words, word: string, wStart = 0, wEnd = word.length): number {
  const { text, offsets } = words
  let lo = 0
  let hi = offsets.length - 2

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const cmp = compareWordSlice(text, offsets[mid]!, offsets[mid + 1]!, word, wStart, wEnd)

    if (cmp === 0)
      return mid
    if (cmp < 0)
      lo = mid + 1
    else
      hi = mid - 1
  }

  return -1
}

function lowerBound(words: Words, prefix: string): number {
  const { text, offsets } = words
  let lo = 0
  let hi = offsets.length - 1

  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (compareWordSlice(text, offsets[mid]!, offsets[mid + 1]!, prefix, 0, prefix.length) < 0)
      lo = mid + 1
    else
      hi = mid
  }

  return lo
}

// The shortest word in `words` sharing `queryWord`'s stem, breaking ties by first appearance in the set.
export function stemForm(words: Words, queryWord: string): string | undefined {
  const target = stem(queryWord)
  const prefix = target.length >= 3 && target.endsWith('y') ? target.slice(0, -1) : target
  const { text, offsets, starts, holders } = words
  const count = offsets.length - 1
  const maxLen = target.length + MAX_STEM_GROWTH
  let bestId = -1
  let bestLen = Infinity
  let bestFirst = Infinity

  for (let id = lowerBound(words, prefix); id < count; id++) {
    const start = offsets[id]!
    const end = offsets[id + 1]!
    const len = end - start

    if (len < prefix.length || !text.startsWith(prefix, start))
      break
    if (len > bestLen || len > maxLen)
      continue

    const candidate = text.slice(start, end)
    if (stem(candidate) !== target)
      continue

    const first = holders[starts[id]!]!
    if (len < bestLen || first < bestFirst) {
      bestId = id
      bestLen = len
      bestFirst = first
    }
  }

  return bestId === -1 ? undefined : text.slice(offsets[bestId]!, offsets[bestId + 1]!)
}

export function topCompletions(words: Words, prefix: string): string[] {
  if (prefix.length < SHORTEST_COMPLETED)
    return []

  const { text, offsets, starts, holders } = words
  const count = offsets.length - 1
  const own: { word: string, uses: number, first: number }[] = []

  for (let id = lowerBound(words, prefix); id < count; id++) {
    const start = offsets[id]!
    const end = offsets[id + 1]!

    if (end - start < prefix.length || !text.startsWith(prefix, start))
      break

    own.push({ word: text.slice(start, end), uses: starts[id + 1]! - starts[id]!, first: holders[starts[id]!]! })
  }

  own.sort((a, b) => b.uses - a.uses || a.word.length - b.word.length || a.first - b.first)

  // Every table completion present in `words` is already in `own` (uses >= 1); any remaining table completion has uses = 0.
  if (own.length >= MOST)
    return own.slice(0, MOST).map(entry => entry.word)

  const picked = own.map(entry => entry.word)
  const seen = picked.length > 0 ? new Set(picked) : undefined
  const need = MOST - picked.length
  const extra: string[] = []

  for (const candidate of tableCompletions(prefix)) {
    if (seen?.has(candidate))
      continue

    // Keep the `need` shortest table-only completions in their original order on ties.
    let insertAt = extra.length
    while (insertAt > 0 && candidate.length < extra[insertAt - 1]!.length)
      insertAt--
    if (insertAt < need) {
      extra.splice(insertAt, 0, candidate)
      if (extra.length > need)
        extra.pop()
    }
  }

  return [...picked, ...extra]
}

export function topRespellings(words: Words, word: string): string[] {
  if (word.length < SHORTEST_RESPELLED)
    return []

  const most = word.length >= TWO_EDITS_FROM ? 2 : 1
  const { text, offsets, starts } = words
  const count = offsets.length - 1
  const ranked: { word: string, edits: number, uses: number }[] = []
  const own = new Set<string>()

  for (let id = 0; id < count; id++) {
    const start = offsets[id]!
    const len = offsets[id + 1]! - start

    if (Math.abs(len - word.length) > most)
      continue

    const edits = distanceSlice(word, text, start, len, most)
    if (edits <= most) {
      const candidate = text.slice(start, start + len)
      own.add(candidate)
      ranked.push({ word: candidate, edits, uses: starts[id + 1]! - starts[id]! })
    }
  }

  // Every table respelling present in `words` is already in `own`; any remaining one has uses = 0.
  for (const [candidate, edits] of tableRespellings(word)) {
    if (!own.has(candidate))
      ranked.push({ word: candidate, edits, uses: 0 })
  }

  ranked.sort((a, b) => a.edits - b.edits || b.uses - a.uses || (a.word < b.word ? -1 : 1))

  return ranked.slice(0, MOST).map(entry => entry.word)
}

export function findInRange(holders: Places, lo: number, hi: number, target: number): number {
  let left = lo
  let right = hi - 1

  while (left <= right) {
    const mid = (left + right) >>> 1
    const val = holders[mid]!

    if (val === target)
      return mid
    if (val < target)
      left = mid + 1
    else
      right = mid - 1
  }

  return -1
}

function forEachCommon(holders: Places, aStart: number, aEnd: number, bStart: number, bEnd: number, visit: (at: number) => void): void {
  let sStart = aStart
  let sEnd = aEnd
  let lStart = bStart
  let lEnd = bEnd

  if (sEnd - sStart > lEnd - lStart)
    [sStart, sEnd, lStart, lEnd] = [lStart, lEnd, sStart, sEnd]

  const sLen = sEnd - sStart
  if (sLen === 0)
    return

  if (sLen * 4 < lEnd - lStart) {
    let lo = lStart
    for (let i = sStart; i < sEnd; i++) {
      const target = holders[i]!
      const found = findInRange(holders, lo, lEnd, target)
      if (found !== -1) {
        visit(target)
        lo = found + 1
      }
    }
    return
  }

  let i = sStart
  let j = lStart
  while (i < sEnd && j < lEnd) {
    const a = holders[i]!
    const b = holders[j]!

    if (a === b) {
      visit(a)
      i++
      j++
    }
    else if (a < b) {
      i++
    }
    else {
      j++
    }
  }
}

function matchesSlice(a: string, aStart: number, b: string, bStart: number, len: number): boolean {
  for (let i = 0; i < len; i++) {
    if (a.charCodeAt(aStart + i) !== b.charCodeAt(bStart + i))
      return false
  }

  return true
}

// Whether `name` holds `word.slice(0, split)` immediately before `word.slice(split)` among its words.
function hasJoinedPair(name: string, word: string, split: number): boolean {
  const lower = normalizeName(name)
  const rightLen = word.length - split
  const len = lower.length
  let prevStart = -1
  let prevLen = 0
  let i = 0

  while (i < len) {
    if (!isLowerAlphaNum(lower.charCodeAt(i))) {
      i++
      continue
    }

    const start = i
    let hasLetter = false
    while (i < len) {
      const ch = lower.charCodeAt(i)
      if (!isLowerAlphaNum(ch))
        break
      if (ch >= 97)
        hasLetter = true
      i++
    }

    if (!hasLetter)
      continue

    const wordLen = i - start
    if (prevLen === split && wordLen === rightLen && matchesSlice(lower, prevStart, word, 0, split) && matchesSlice(lower, start, word, split, rightLen))
      return true

    prevStart = start
    prevLen = wordLen
  }

  return false
}

// Visits each icon holding two neighbouring words whose concatenation is `word` (e.g. `log-out` for `logout`), skipping `skip` and visiting each icon at most once.
export function forEachJoined(words: Words, names: readonly string[], word: string, skip: ReadonlySet<number>, visit: (at: number) => void): void {
  if (word.length < 2)
    return

  const splits: [number, number, number][] = []
  for (let split = 1; split < word.length; split++) {
    const leftId = wordId(words, word, 0, split)
    if (leftId === -1)
      continue
    const rightId = wordId(words, word, split, word.length)
    if (rightId !== -1)
      splits.push([split, leftId, rightId])
  }

  if (splits.length === 0)
    return

  const { starts, holders } = words
  const seen = splits.length > 1 ? new Set<number>() : undefined

  for (const [split, leftId, rightId] of splits) {
    forEachCommon(holders, starts[leftId]!, starts[leftId + 1]!, starts[rightId]!, starts[rightId + 1]!, (at) => {
      if ((skip.size > 0 && skip.has(at)) || !hasJoinedPair(names[at]!, word, split))
        return
      if (seen !== undefined) {
        if (seen.has(at))
          return
        seen.add(at)
      }
      visit(at)
    })
  }
}
