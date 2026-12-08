import { byStem, nameParts, nameWords, stem } from './name-words'
import { completions, MOST, respellings } from './spelling'
import { relatedWords, tableCompletions, tableForm, tableRespellings } from './table'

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

// Each word the names hold, with the places in the set of the names holding it: those of word `id` sit in `holders` from `starts[id]` up to `starts[id + 1]`, in the set's order.
// One array of places for every word rather than one array of names per word, as a catalog of 285 sets holds 600,000 names (#517).
interface Holders {
  ids: Map<string, number>
  starts: Uint32Array
  holders: Uint32Array
}

interface Words extends Holders {
  // Each word, in the order the names first hold it.
  list: string[]
}

interface Index {
  names: readonly string[]
  byWord: Words
  // Each two neighbouring words of a name joined, as `log-out` holds `logout`.
  byJoined: Holders
  // How many parts each name has, by its place in the set.
  parts: Uint16Array
  // Each stem of the names' words to its plain form, made on the first word the names and the table both miss.
  stems?: Map<string, string>
}

// The words met so far, and each word and the name holding it as two numbers in a row, packed into `Words` once every name is read.
interface WordsBuilder {
  list: string[]
  ids: Map<string, number>
  pairs: number[]
}

const SPACES = /\s+/g
const BOUNDARY = /[^a-z0-9]/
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
  const names = isNames(source) ? unique(source) : [...Object.keys(source.icons), ...Object.keys(source.aliases ?? {})]
  const byWord: WordsBuilder = { list: [], ids: new Map(), pairs: [] }
  const byJoined: WordsBuilder = { list: [], ids: new Map(), pairs: [] }
  const parts = new Uint16Array(names.length)

  for (const [at, name] of names.entries()) {
    const ordered = nameWords(name)

    parts[at] = nameParts(name)

    for (const word of new Set(ordered))
      listUnder(byWord, word, at)

    for (let i = 1; i < ordered.length; i++)
      listUnder(byJoined, ordered[i - 1]! + ordered[i]!, at)
  }

  const index = { names, byWord: { list: byWord.list, ...packed(byWord) }, byJoined: packed(byJoined), parts }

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

function listUnder(words: WordsBuilder, word: string, at: number): void {
  let id = words.ids.get(word)

  if (id === undefined) {
    id = words.list.length
    words.list.push(word)
    words.ids.set(word, id)
  }

  words.pairs.push(id, at)
}

// The pairs sorted by word, each word's names staying in the order they were met.
function packed({ list, ids, pairs }: WordsBuilder): Holders {
  const starts = new Uint32Array(list.length + 1)
  const holders = new Uint32Array(pairs.length / 2)

  for (let i = 0; i < pairs.length; i += 2)
    starts[pairs[i]! + 1]!++
  for (let id = 1; id <= list.length; id++)
    starts[id]! += starts[id - 1]!

  const next = starts.slice(0, list.length)

  for (let i = 0; i < pairs.length; i += 2)
    holders[next[pairs[i]!]!++] = pairs[i + 1]!

  return { ids, starts, holders }
}

// The places of the names holding `word`, in the set's order.
function holding(words: Holders, word: string): Uint32Array | undefined {
  const id = words.ids.get(word)

  return id === undefined ? undefined : words.holders.subarray(words.starts[id], words.starts[id + 1])
}

function uses(words: Holders, word: string): number {
  const id = words.ids.get(word)

  return id === undefined ? 0 : words.starts[id + 1]! - words.starts[id]!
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

  if (byWord.ids.has(word) || relatedWords(word).length > 0)
    return new Map([[word, 1]])

  index.stems ??= byStem(byWord.list)
  const form = index.stems.get(stem(word)) ?? tableForm(word)
  // Ranking the table-only completions by the names their related words reach was benched and lost half a point of prefix recall to the shortest first.
  const completed = [...new Set([...completions(word, byWord.list), ...tableCompletions(word)])]
    .sort((a, b) => uses(byWord, b) - uses(byWord, a) || a.length - b.length)
    .slice(0, MOST)
  const respelled = [...new Map([...tableRespellings(word), ...respellings(word, byWord.list)])]
    .sort((a, b) => a[1] - b[1] || uses(byWord, b[0]) - uses(byWord, a[0]) || (a[0] < b[0] ? -1 : 1))
    .slice(0, MOST)
  const found = new Map(respelled.map(([candidate]) => [candidate, RESPELLING_WEIGHT]))

  for (const candidate of completed)
    found.set(candidate, Math.max(found.get(candidate) ?? 0, COMPLETION_WEIGHT))
  if (form !== undefined)
    found.set(form, 1)

  return found
}

// How a name holds the query as typed: the name itself, its first words, whole words further in, every query word in any order, the start of a word, or inside a word.
const enum Held { Name, FirstWords, Words, EveryWord, WordStart, InsideWord }

function held(name: string, literal: string): Held | undefined {
  if (name === literal)
    return Held.Name

  let best: Held | undefined

  for (let at = name.indexOf(literal); at !== -1 && at < name.length; at = name.indexOf(literal, at + 1)) {
    const end = at + literal.length
    const startsWord = at === 0 || BOUNDARY.test(name[at - 1]!)
    const endsWord = end === name.length || BOUNDARY.test(name[end]!)
    const rank = !startsWord ? Held.InsideWord : !endsWord ? Held.WordStart : at === 0 ? Held.FirstWords : Held.Words

    best = best === undefined ? rank : Math.min(best, rank)
  }

  return best
}

// The names holding each of several words whole, in any order.
function holdingEvery(words: string[], index: Index): Set<number> {
  if (words.length < 2)
    return new Set()

  // The names holding the word fewest names hold, kept when their own words hold the others too.
  const fewest = words.map(word => holding(index.byWord, word) ?? new Uint32Array()).reduce((a, b) => b.length < a.length ? b : a)

  return new Set(fewest.filter((at) => {
    const own = new Set(nameWords(index.names[at]!))

    return words.every(word => own.has(word))
  }))
}

// A page of the icon names of a set, or of a list of names, matching `query`: the names holding it as whole words first (the exact name, names starting with it, names holding it further in, names holding each of its words in any order), then names starting a word with it, then the icons a related word, a completion or a respelling names, those answering more of the query's words first, then names holding it inside a word.
export function findIcons(source: readonly string[] | IconifyNames, query: string, page: IconPage = {}): string[] {
  const { limit = Infinity, offset = 0 } = page
  if (!Number.isInteger(offset) || offset < 0 || !(limit === Infinity || (Number.isInteger(limit) && limit >= 1)))
    throw new RangeError(PAGE_REFUSAL)

  const needle = query.trim().toLowerCase()
  const index = indexOf(source)
  const { names } = index
  const literal = needle.replace(SPACES, '-')
  const typedWords = [...new Set(nameWords(needle))]
  const every = holdingEvery(typedWords, index)
  // The places of the names holding the query, one list per way of holding it, each in the set's order.
  const byHeld: number[][] = [[], [], [], [], [], []]
  const rankOf = new Map<number, Held>()

  for (const [at, name] of names.entries()) {
    const rank = name.includes(literal) ? held(name, literal) : undefined

    if (rank !== undefined) {
      byHeld[rank]!.push(at)
      rankOf.set(at, rank)
    }
  }

  // A name holding every query word moves up to that rank unless it holds the query better already.
  const moved = new Set([...every].filter(at => (rankOf.get(at) ?? Held.InsideWord + 1) > Held.EveryWord))

  if (moved.size > 0) {
    byHeld[Held.EveryWord] = [...moved]
    byHeld[Held.WordStart] = byHeld[Held.WordStart]!.filter(at => !moved.has(at))
    byHeld[Held.InsideWord] = byHeld[Held.InsideWord]!.filter(at => !moved.has(at))
  }

  const literals = byHeld.slice(0, Held.InsideWord).flat()
  // Each credited name's score, and the query words it answers as one bit each, so a word counts once however many readings reach it.
  const scores = new Map<number, { score: number, answered: number }>()

  // Weighting each word by how rare it is among the names was benched and lost the multi-word queries, as `off` is common yet is what `hide` means.
  const creditNames = (holders: Uint32Array | undefined, weight: number, answering: number) => {
    for (const at of holders ?? []) {
      const gained = weight / index.parts[at]!
      const known = scores.get(at)

      if (known === undefined) {
        scores.set(at, { score: gained, answered: answering })
      }
      else {
        known.score += gained
        known.answered |= answering
      }
    }
  }
  const credit = (word: string, weight: number, answering: number) => {
    creditNames(holding(index.byWord, word), weight, answering)
    creditNames(holding(index.byJoined, word), weight, answering)
  }

  // Two neighbouring query words also stand for the word they make joined when it is known, as `sign out` for `signout`: it answers both through the names holding it and its strong relations, as `checkmark` means `check`, while a weak one, as `adduser` to `user`, only adds to the score.
  const apart = typedWords.map((typed, i) => ({ typed, bits: bit(i), floor: 0 }))
  const joined = typedWords.slice(1)
    .map((word, i) => ({ typed: typedWords[i]! + word, bits: bit(i) | bit(i + 1), floor: JOINED_ANSWERS }))
    .filter(({ typed }) => index.byWord.ids.has(typed) || relatedWords(typed).length > 0)

  for (const { typed, bits, floor } of [...apart, ...joined]) {
    for (const [reading, weight] of readings(typed, index)) {
      credit(reading, weight * OWN_WEIGHT, bits)

      for (const [related, strength] of relatedWords(reading))
        credit(related, weight * strength, strength >= floor ? bits : 0)
    }
  }

  const shown = new Set(literals)
  const related = [...scores]
    .filter(([at]) => !shown.has(at))
    .map(([at, { score, answered }]) => ({ at, score, answered: ones(answered) }))
    .sort((a, b) => b.answered - a.answered || b.score - a.score || a.at - b.at)
    .map(({ at }) => at)

  // A name holding the query only inside a word, as `spinner` holds `pin`, comes last.
  const shownToo = new Set(related)
  const inside = byHeld[Held.InsideWord]!.filter(at => !shownToo.has(at))

  return [...literals, ...related, ...inside].slice(offset, offset + limit).map(at => names[at]!)
}
