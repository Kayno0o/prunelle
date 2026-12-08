// A word this long or more is completed or respelled; shorter ones match too much.
export const SHORTEST_COMPLETED = 3
export const SHORTEST_RESPELLED = 4
// From this length a word may be two edits off, else one.
export const TWO_EDITS_FROM = 8
export const MOST = 3

// Every known word starting with `word`, unsorted.
export function completions(word: string, vocabulary: Iterable<string>): string[] {
  if (word.length < SHORTEST_COMPLETED)
    return []

  const found: string[] = []

  for (const candidate of vocabulary) {
    if (candidate.startsWith(word))
      found.push(candidate)
  }

  return found
}

// Every known word one edit from `word` (two for a long one), a swap of neighbour letters counting as one, with its edits, unsorted.
export function respellings(word: string, vocabulary: Iterable<string>): [string, number][] {
  if (word.length < SHORTEST_RESPELLED)
    return []

  const most = word.length >= TWO_EDITS_FROM ? 2 : 1
  const found: [string, number][] = []

  for (const candidate of vocabulary) {
    if (Math.abs(candidate.length - word.length) > most)
      continue

    const edits = distance(word, candidate, most)

    if (edits <= most)
      found.push([candidate, edits])
  }

  return found
}

// The known words closest to `word`, as `respellings` finds them, the closest first.
export function closeWords(word: string, vocabulary: Iterable<string>): string[] {
  return respellings(word, vocabulary).sort((a, b) => a[1] - b[1]).slice(0, MOST).map(([candidate]) => candidate)
}

// Three rows reused by every distance, as one is measured against each of some 29,000 words per typed word.
let rows = [new Int32Array(64), new Int32Array(64), new Int32Array(64)]

// Damerau-Levenshtein distance (optimal string alignment) against a slice of `b`, giving up past `most` once a whole row is above it.
export function distanceSlice(a: string, b: string, bStart: number, bLen: number, most = Infinity): number {
  const aLen = a.length
  if (Math.abs(aLen - bLen) > most)
    return most + 1
  // A single edit on strings of 3+ chars cannot alter both ends at once.
  if (most === 1 && aLen >= 3 && bLen >= 3 && a.charCodeAt(0) !== b.charCodeAt(bStart) && a.charCodeAt(aLen - 1) !== b.charCodeAt(bStart + bLen - 1))
    return 2

  if (rows[0]!.length <= bLen)
    rows = [new Int32Array(bLen * 2), new Int32Array(bLen * 2), new Int32Array(bLen * 2)]

  let [before, previous, row] = rows as [Int32Array, Int32Array, Int32Array]

  for (let j = 0; j <= bLen; j++)
    previous[j] = j

  for (let i = 1; i <= aLen; i++) {
    const aCur = a.charCodeAt(i - 1)
    const aPrev = i > 1 ? a.charCodeAt(i - 2) : -1
    row[0] = i
    let lowest = i

    for (let j = 1; j <= bLen; j++) {
      const bCur = b.charCodeAt(bStart + j - 1)
      const cost = aCur === bCur ? 0 : 1
      let value = Math.min(previous[j]! + 1, row[j - 1]! + 1, previous[j - 1]! + cost)

      if (i > 1 && j > 1 && aCur === b.charCodeAt(bStart + j - 2) && aPrev === bCur)
        value = Math.min(value, before[j - 2]! + 1)

      row[j] = value
      if (value < lowest)
        lowest = value
    }

    if (lowest > most)
      return lowest

    ;[before, previous, row] = [previous, row, before]
  }

  return previous[bLen]!
}

// Damerau-Levenshtein distance (optimal string alignment), giving up past `most` once a whole row is above it.
export function distance(a: string, b: string, most = Infinity): number {
  return distanceSlice(a, b, 0, b.length, most)
}
