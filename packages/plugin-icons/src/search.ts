import type { Parts, Words } from './words-index'
import { nameWords } from './name-words'
import { relatedWords, tableForm } from './table'
import { buildWordIndex, findInRange, forEachJoined, isLowerAlphaNum, stemForm, topCompletions, topRespellings, wordId } from './words-index'

export { relatedWords }

// An iconify set as `@iconify-json/<prefix>/icons.json` holds it, of which only the names of its icons and aliases are read.
export interface IconifyNames {
  icons: Record<string, unknown>
  aliases?: Record<string, unknown> | undefined
}

export interface IconPage {
  limit?: number | undefined
  offset?: number | undefined
}

interface Index {
  names: readonly string[]
  byWord: Words
  // How many parts each name has, by its place in the set.
  parts: Parts
}

const SPACES = /\s+/g
// A word typed as given counts twice what a related word, a completion or a respelling brings.
const OWN_WEIGHT = 2
const COMPLETION_WEIGHT = 0.7
const RESPELLING_WEIGHT = 0.8
// How strongly a joined word must relate to a word for that word to answer both typed words.
const JOINED_ANSWERS = 0.5
const PAGE_REFUSAL = '@prunellejs/icons: findIcons pages from a whole offset of 0 or more, by a whole limit of 1 or more: clamp the page a request asks for before searching.'

// One index per names array or set object, so a set imported once is indexed once.
const indexes = new WeakMap<readonly string[] | IconifyNames, Index>()

function indexOf(source: readonly string[] | IconifyNames): Index {
  const known = indexes.get(source)

  if (known)
    return known

  // A name listed twice is one icon, found once.
  const names = isNames(source)
    ? unique(source)
    : source.aliases
      ? [...Object.keys(source.icons), ...Object.keys(source.aliases)]
      : Object.keys(source.icons)

  const index: Index = { names, ...buildWordIndex(names) }

  indexes.set(source, index)

  return index
}

function isNames(source: readonly string[] | IconifyNames): source is readonly string[] {
  return Array.isArray(source)
}

function unique(names: readonly string[]): readonly string[] {
  const distinct = new Set(names)

  return distinct.size === names.length ? names : [...distinct]
}

// The bit of the query word at `at`, words past the 31st sharing the last bit a number holds.
function bit(at: number): number {
  return 1 << Math.min(at, 30)
}

function ones(bits: number): number {
  let count = 0

  for (let rest = bits; rest !== 0; rest &= rest - 1)
    count++

  return count
}

// What a typed word stands for, with its weight: itself when the names or the table know it, else the names' or the table's form of its stem, the three most used of its completions and the three closest of its respellings, the most used first among equals.
// The table's side of a typed word is read once for every set; a word reached both ways keeps the larger weight.
function readings(word: string, index: Index): Map<string, number> {
  const { byWord } = index

  if (wordId(byWord, word) !== -1 || relatedWords(word).length > 0)
    return new Map([[word, 1]])

  const form = stemForm(byWord, word) ?? tableForm(word)
  // Ranking the table-only completions by the names their related words reach was benched and lost half a point of prefix recall to the shortest first.
  const completed = topCompletions(byWord, word)
  const respelled = topRespellings(byWord, word)
  const found = new Map(respelled.map(candidate => [candidate, RESPELLING_WEIGHT]))

  for (const candidate of completed)
    found.set(candidate, Math.max(found.get(candidate) ?? 0, COMPLETION_WEIGHT))
  if (form !== undefined)
    found.set(form, 1)

  return found
}

// How a name holds the query as typed: the name itself, its first words, whole words further in, every query word in any order, the start of a word, or inside a word.
const enum Held { Name, FirstWords, Words, EveryWord, WordStart, InsideWord }

function held(name: string, literal: string, first: number): Held {
  if (first === 0 && name.length === literal.length)
    return Held.Name

  let best: Held = Held.InsideWord

  for (let at = first; at !== -1 && at < name.length; at = name.indexOf(literal, at + 1)) {
    const end = at + literal.length
    const startsWord = at === 0 || !isLowerAlphaNum(name.charCodeAt(at - 1))
    const endsWord = end === name.length || !isLowerAlphaNum(name.charCodeAt(end))
    const rank = !startsWord ? Held.InsideWord : !endsWord ? Held.WordStart : at === 0 ? Held.FirstWords : Held.Words

    if (rank < best) {
      best = rank
      if (best === Held.FirstWords)
        return best
    }
  }

  return best
}

// The places of the names holding each of several words whole, in any order, in the set's order.
function holdingEvery(words: string[], index: Index): number[] {
  if (words.length < 2)
    return []

  const { byWord } = index
  const ranges: [number, number][] = []

  for (let i = 0; i < words.length; i++) {
    const id = wordId(byWord, words[i]!)
    if (id === -1)
      return []
    ranges.push([byWord.starts[id]!, byWord.starts[id + 1]!])
  }

  ranges.sort((a, b) => (a[1] - a[0]) - (b[1] - b[0]))

  const { holders } = byWord
  const [s0, e0] = ranges[0]!
  let current: number[] = []

  for (let p = s0; p < e0; p++)
    current.push(holders[p]!)

  for (let r = 1; r < ranges.length && current.length > 0; r++) {
    const [s, e] = ranges[r]!
    const next: number[] = []
    let lo = s

    for (let i = 0; i < current.length; i++) {
      const target = current[i]!
      const found = findInRange(holders, lo, e, target)
      if (found !== -1) {
        next.push(target)
        lo = found + 1
      }
    }

    current = next
  }

  return current
}

// A page of the icon names of a set, or of a list of names, matching `query`: the names holding it as whole words first (the exact name, names starting with it, names holding it further in, names holding each of its words in any order), then names starting a word with it, then the icons a related word, a completion or a respelling names, those answering more of the query's words first, then names holding it inside a word.
export function findIcons(source: readonly string[] | IconifyNames, query: string, page: IconPage = {}): string[] {
  const { limit = Infinity, offset = 0 } = page
  if (!Number.isInteger(offset) || offset < 0 || !(limit === Infinity || (Number.isInteger(limit) && limit >= 1)))
    throw new RangeError(PAGE_REFUSAL)

  const needle = query.trim().toLowerCase()
  const index = indexOf(source)
  const { names, byWord, parts } = index

  if (needle === '') {
    const emptyAt = names.indexOf('')
    if (emptyAt === -1)
      return names.slice(offset, offset + limit)

    const ordered = [names[emptyAt]!, ...names.slice(0, emptyAt), ...names.slice(emptyAt + 1)]
    return ordered.slice(offset, offset + limit)
  }

  const literal = needle.replace(SPACES, '-')
  const typedWords = [...new Set(nameWords(needle))]
  const every = holdingEvery(typedWords, index)
  // The places of the names holding the query, one list per way of holding it, each in the set's order.
  const byHeld: number[][] = [[], [], [], [], [], []]
  let everyIdx = 0

  for (let at = 0; at < names.length; at++) {
    const hasEvery = everyIdx < every.length && every[everyIdx] === at
    if (hasEvery)
      everyIdx++

    const name = names[at]!
    const first = name.indexOf(literal)
    let rank = first !== -1 ? held(name, literal, first) : undefined

    // A name holding every query word moves up to that rank unless it holds the query better already.
    if (hasEvery && (rank === undefined || rank > Held.EveryWord))
      rank = Held.EveryWord

    if (rank !== undefined)
      byHeld[rank]!.push(at)
  }

  const literals = byHeld.slice(0, Held.InsideWord).flat()
  const shown = new Set(literals)
  // Each credited name's score, and the query words it answers as one bit each, so a word counts once however many readings reach it.
  const scores = new Map<number, { score: number, answered: number }>()

  // Weighting each word by how rare it is among the names was benched and lost the multi-word queries, as `off` is common yet is what `hide` means.
  const creditAt = (at: number, weight: number, answering: number) => {
    if (shown.size > 0 && shown.has(at))
      return

    const gained = weight / parts[at]!
    const known = scores.get(at)

    if (known === undefined) {
      scores.set(at, { score: gained, answered: answering })
    }
    else {
      known.score += gained
      known.answered |= answering
    }
  }

  const credit = (word: string, weight: number, answering: number) => {
    const id = wordId(byWord, word)
    if (id !== -1) {
      const end = byWord.starts[id + 1]!
      for (let i = byWord.starts[id]!; i < end; i++)
        creditAt(byWord.holders[i]!, weight, answering)
    }

    forEachJoined(byWord, names, word, shown, at => creditAt(at, weight, answering))
  }

  // Two neighbouring query words also stand for the word they make joined when it is known, as `sign out` for `signout`: it answers both through the names holding it and its strong relations, as `checkmark` means `check`, while a weak one, as `adduser` to `user`, only adds to the score.
  const apart = typedWords.map((typed, i) => ({ typed, bits: bit(i), floor: 0 }))
  const joined = typedWords.slice(1)
    .map((word, i) => ({ typed: typedWords[i]! + word, bits: bit(i) | bit(i + 1), floor: JOINED_ANSWERS }))
    .filter(({ typed }) => wordId(byWord, typed) !== -1 || relatedWords(typed).length > 0)

  for (const { typed, bits, floor } of [...apart, ...joined]) {
    for (const [reading, weight] of readings(typed, index)) {
      credit(reading, weight * OWN_WEIGHT, bits)

      for (const [related, strength] of relatedWords(reading))
        credit(related, weight * strength, strength >= floor ? bits : 0)
    }
  }

  const related = [...scores]
    .map(([at, { score, answered }]) => ({ at, score, answered: ones(answered) }))
    .sort((a, b) => b.answered - a.answered || b.score - a.score || a.at - b.at)
    .map(({ at }) => at)

  // A name holding the query only inside a word, as `spinner` holds `pin`, comes last.
  const inside = byHeld[Held.InsideWord]!
  if (inside.length === 0)
    return [...literals, ...related].slice(offset, offset + limit).map(at => names[at]!)

  const shownToo = new Set(related)
  const filteredInside = inside.filter(at => !shownToo.has(at))

  return [...literals, ...related, ...filteredInside].slice(offset, offset + limit).map(at => names[at]!)
}
