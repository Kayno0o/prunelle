import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stem } from '../../plugin-icons/src/name-words'
import { icons } from '../../plugin-icons/src/plugin'
import { findIcons } from '../../plugin-icons/src/search'
import { closeWords } from '../../plugin-icons/src/spelling'

describe('findIcons', () => {
  it('lists the exact name first, then names starting with the query, then names holding it', () => {
    expect(findIcons(['arrow-home', 'home-2', 'home'], 'home')).toEqual(['home', 'home-2', 'arrow-home'])
  })

  it('reads the spaces of a query as the dashes of a name', () => {
    expect(findIcons(['cart', 'shopping-cart'], 'shopping cart')).toEqual(['shopping-cart', 'cart'])
  })

  it('finds a misspelled word one edit away', () => {
    expect(findIcons(['shopping-cart', 'bag'], 'shoping')).toEqual(['shopping-cart'])
  })

  it('finds two letters swapped as one edit', () => {
    expect(findIcons(['bell', 'calendar'], 'blel')).toEqual(['bell'])
  })

  it('takes two edits from a word of eight letters, one below', () => {
    expect(findIcons(['notebook', 'keyboard'], 'notbokk')).toEqual([])
    expect(findIcons(['notebook', 'keyboard'], 'notbookk')).toEqual(['notebook'])
  })

  it('leaves a word the names already know as it is, rather than respelling it', () => {
    expect(findIcons(['card', 'cart'], 'card')).toEqual(['card'])
  })

  // `boo x` holds no name literally, so only completions of `boo` answer.
  it('completes a half-typed word into its three most used name words, the shortest first among equals', () => {
    expect(findIcons(['bookmark', 'bookmark-off', 'booklet', 'boost', 'books'], 'boo x')).toEqual(['bookmark', 'boost', 'books', 'bookmark-off'])
  })

  it('neither completes nor respells a word of two letters', () => {
    expect(findIcons(['arrow', 'upload'], 'up x')).toEqual([])
    expect(findIcons(['arrow', 'upload'], 'ux')).toEqual([])
  })

  it('pages the matches as one list', () => {
    expect(findIcons(['bin-3', 'bin-2', 'bin'], 'bin', { offset: 1, limit: 2 })).toEqual(['bin-3', 'bin-2'])
  })

  it('lists every name for an empty query, paged', () => {
    expect(findIcons(['a', 'b', 'c'], '  ', { offset: 1, limit: 1 })).toEqual(['b'])
  })

  // `dog` holds no name, so only the readings of `dair` answer: `dairy` by completion and respelling, `hair` by respelling.
  it('credits a word reached by both a completion and a respelling once', () => {
    expect(findIcons(['hair', 'dairy'], 'dair dog')).toEqual(['hair', 'dairy'])
  })

  it('counts a word repeated in the query once', () => {
    expect(findIcons(['trash', 'home'], 'trash home home')).toEqual(['trash', 'home'])
  })

  it('ranks an icon matching more of the query words above one matching fewer', () => {
    expect(findIcons(['left', 'arrow-big-left'], 'arrow left')).toEqual(['arrow-big-left', 'left'])
  })

  it('lists a name holding the query inside a word last', () => {
    expect(findIcons(['spinner', 'map', 'pin'], 'pin')).toEqual(['pin', 'spinner'])
  })

  it('ranks a name by where it holds the query best', () => {
    expect(findIcons(['pinboard', 'pinwheel-pin'], 'pin')).toEqual(['pinwheel-pin', 'pinboard'])
  })

  it('lists once a name holding every query word that also holds the query at the start of or inside a word', () => {
    expect(findIcons(['arrow-lefty-left', 'sarrow-left-arrow'], 'arrow left')).toEqual(['arrow-lefty-left', 'sarrow-left-arrow'])
  })

  it('ranks a name ending with the query word above names holding it inside a word', () => {
    expect(findIcons(['inbox', 'box', 'square-x', 'x'], 'x')).toEqual(['x', 'square-x', 'inbox', 'box'])
  })

  it('ranks a name holding every query word, in any order, above names holding one', () => {
    expect(findIcons(['arrow-west', 'chevron-left', 'arrow-big-left-line'], 'left arrow')).toEqual(['arrow-big-left-line', 'arrow-west', 'chevron-left'])
  })

  it('finds a word in a name holding its two halves, as `logout` in `log-out`', () => {
    expect(findIcons(['letter-o', 'log-out'], 'logout')).toEqual(['log-out'])
  })

  it('reads two query words joined when the names know the joined word', () => {
    expect(findIcons(['sign', 'signout'], 'sign out')).toEqual(['signout', 'sign'])
  })

  it('neither completes nor respells two query words joined', () => {
    expect(findIcons(['zoom', 'zoomouts'], 'zoom out')).toEqual(['zoom'])
  })

  it('counts every segment of a name, so a variant ranks below the plain icon', () => {
    expect(findIcons(['user-x', 'user-2', 'user', 'user-plus'], 'add user')).toEqual(['user', 'user-x', 'user-2', 'user-plus'])
  })

  it('lists a name passed twice once', () => {
    expect(findIcons(['plus', 'plus', 'add-plus', 'add-plus'], 'plus')).toEqual(['plus', 'add-plus'])
  })

  it('credits a word a name repeats once, so the name ranks by its length alone', () => {
    expect(findIcons(['plus-x-plus', 'plus-x'], 'plusx')).toEqual(['plus-x', 'plus-x-plus'])
  })

  it('credits a joined word a name repeats or splits two ways once, and ignores numeric segments between its halves', () => {
    expect(findIcons(['log-out-x-log-out', 'log-out-x'], 'logout')).toEqual(['log-out-x', 'log-out-x-log-out'])
    expect(findIcons(['a-bc-ab-c', 'ab-c-x'], 'abc')).toEqual(['ab-c-x', 'a-bc-ab-c'])
    expect(findIcons(['log-2-out', 'Log-Out'], 'logout')).toEqual(['Log-Out', 'log-2-out'])
  })

  it('keeps the first-seen word among equal-length words sharing a stem', () => {
    expect(findIcons(['frames', 'framed'], 'framing')).toEqual(['frames'])
    expect(findIcons(['framed', 'frames'], 'framing')).toEqual(['framed'])
  })

  it('counts more than 255 parts without wrapping the part count', () => {
    const long = `plus-${Array.from({ length: 256 }, () => 'x').join('-')}`

    expect(findIcons([long, 'plus-a-b'], 'plusx')).toEqual(['plus-a-b', long])
  })

  it('places an empty name first for an empty query', () => {
    expect(findIcons(['a', '', 'b'], '')).toEqual(['', 'a', 'b'])
  })

  it('respells a typo into the most used of equally close words', () => {
    expect(findIcons(['mark', 'dark', 'bark', 'park', 'park-car', 'park-bus'], 'tark')).toEqual(['dark', 'bark', 'park', 'park-car', 'park-bus'])
  })

  it('reads a word nobody knows as the names\' form of it', () => {
    expect(findIcons(['magnifier', 'file'], 'filing')).toEqual(['file'])
    expect(findIcons(['magnifier', 'file'], 'saving')).toEqual([])
  })

  it('refuses a page that is not whole, a negative offset or a limit below 1', () => {
    const refusal = '@prunellejs/icons: findIcons pages from a whole offset of 0 or more, by a whole limit of 1 or more: clamp the page a request asks for before searching.'

    expect(() => findIcons(['home'], 'home', { offset: -1 })).toThrow(refusal)
    expect(() => findIcons(['home'], 'home', { offset: 0.5 })).toThrow(refusal)
    expect(() => findIcons(['home'], 'home', { limit: 0 })).toThrow(refusal)
    expect(() => findIcons(['home'], 'home', { limit: 1.5 })).toThrow(refusal)
    expect(() => findIcons(['home'], 'home', { limit: Number.NaN })).toThrow(refusal)
    expect(findIcons(['home'], 'home', { offset: 0, limit: 1 })).toEqual(['home'])
  })
})

describe('stem', () => {
  it('gives the forms of a word one stem, and keeps three letters at least', () => {
    const words = ['batteries', 'boxes', 'switches', 'buses', 'users', 'glass', 'status', 'analysis', 'checked', 'speed', 'searching', 'running', 'added', 'watt', 'filled', 'saving', 'saved', 'save', 'eyes', 'ring', 'gas']

    expect(words.map(stem)).toEqual(['battery', 'box', 'switch', 'bus', 'user', 'glass', 'status', 'analysis', 'check', 'speed', 'search', 'run', 'add', 'watt', 'fill', 'sav', 'sav', 'sav', 'eye', 'ring', 'gas'])
  })
})

describe('closeWords', () => {
  it('gives the known words nearest a mistyped one, the closest first, and none for a word under four letters', () => {
    expect(closeWords('arow', ['arrow', 'home', 'arrows'])).toEqual(['arrow'])
    expect(closeWords('hom', ['home'])).toEqual([])
  })
})

describe('the shipped package', () => {
  it('holds no word table, so it stays small (#442)', () => {
    const dir = join(import.meta.dir, '../../plugin-icons/src')
    const bytes = readdirSync(dir).reduce((sum, file) => sum + statSync(join(dir, file)).size, 0)

    expect(bytes).toBeLessThan(150_000)
  })
})

describe('findIcons over an iconify set', () => {
  it('searches the names of its icons and of its aliases', () => {
    const set = { icons: { home: {}, star: {} }, aliases: { house: { parent: 'home' } } }

    expect(findIcons(set, 'ho')).toEqual(['home', 'house'])
  })
})

describe('prunelle icons-find', () => {
  const roots: string[] = []

  afterAll(() => {
    for (const root of roots)
      rmSync(root, { recursive: true, force: true })
  })

  function appWith(sets: Record<string, string[]>): string {
    const root = mkdtempSync(join(tmpdir(), 'prunelle-icons-find-'))
    roots.push(root)

    for (const [prefix, names] of Object.entries(sets)) {
      const dir = join(root, 'node_modules/@iconify-json', prefix)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'icons.json'), JSON.stringify({ prefix, icons: Object.fromEntries(names.map(name => [name, { body: '' }])) }))
    }

    return root
  }

  async function run(root: string, args: string[], options: Parameters<typeof icons>[0] = {}): Promise<string[]> {
    const log = spyOn(console, 'log').mockImplementation(() => {})

    try {
      await icons(options).commands!['icons-find']!(args, root, { store: undefined })

      return log.mock.calls.map(call => String(call[0]))
    }
    finally {
      log.mockRestore()
    }
  }

  it('prints the import specifiers of every installed set matching the words, set by set', async () => {
    const root = appWith({ tabler: ['trash', 'home'], lucide: ['trash-2'], mdi: ['trash-can'] })

    expect(await run(root, ['trahs'])).toEqual(['~icons/lucide/trash-2', '~icons/mdi/trash-can', '~icons/tabler/trash'])
  })

  it('finds a set hoisted to a parent folder, as a workspace installs it', async () => {
    const root = appWith({ tabler: ['home'] })
    mkdirSync(join(root, 'apps/site'), { recursive: true })

    expect(await run(join(root, 'apps/site'), ['home'])).toEqual(['~icons/tabler/home'])
  })

  it('takes a set from the nearest node_modules when a parent has it too', async () => {
    const root = appWith({ tabler: ['home-far'] })
    mkdirSync(join(root, 'apps/site/node_modules/@iconify-json/tabler'), { recursive: true })
    writeFileSync(join(root, 'apps/site/node_modules/@iconify-json/tabler/icons.json'), JSON.stringify({ prefix: 'tabler', icons: { 'home-near': { body: '' } } }))

    expect(await run(join(root, 'apps/site'), ['home'])).toEqual(['~icons/tabler/home-near'])
  })

  it('finds the sets of @iconify/json, an installed @iconify-json package first', async () => {
    const root = appWith({ mdi: ['home-outline'] })
    mkdirSync(join(root, 'node_modules/@iconify/json/json'), { recursive: true })
    writeFileSync(join(root, 'node_modules/@iconify/json/json/mdi.json'), JSON.stringify({ prefix: 'mdi', icons: { 'home-old': { body: '' } } }))
    writeFileSync(join(root, 'node_modules/@iconify/json/json/lucide.json'), JSON.stringify({ prefix: 'lucide', icons: { home: { body: '' } } }))

    expect(await run(root, ['home'])).toEqual(['~icons/lucide/home', '~icons/mdi/home-outline'])
  })

  it('searches the sets passed to icons() too', async () => {
    const root = appWith({ tabler: ['home'] })

    expect(await run(root, ['home'], { sets: { brand: { prefix: 'brand', icons: { 'home-logo': { body: '' } } } } })).toEqual(['~icons/brand/home-logo', '~icons/tabler/home'])
  })

  it('searches the app\'s folder of .svg files, as the set local', async () => {
    const root = appWith({ tabler: ['home'] })
    mkdirSync(join(root, 'src/icons'), { recursive: true })
    writeFileSync(join(root, 'src/icons/home-logo.svg'), '<svg viewBox="0 0 8 8"><rect/></svg>')

    expect(await run(root, ['home'])).toEqual(['~icons/local/home-logo', '~icons/tabler/home'])
  })

  it('searches only the set --set names, as many as --limit says', async () => {
    const root = appWith({ tabler: ['home', 'home-2', 'home-3'], lucide: ['home'] })

    expect(await run(root, ['home', '--set', 'tabler', '--limit', '2'])).toEqual(['~icons/tabler/home', '~icons/tabler/home-2'])
  })

  it('prints at most 10 icons per set', async () => {
    const root = appWith({ mini: ['home-a', 'home-b', 'home-c', 'home-d', 'home-e', 'home-f', 'home-g', 'home-h', 'home-i', 'home-j', 'home-k'] })

    expect(await run(root, ['home'])).toHaveLength(10)
  })

  it('fails when no icon set is installed', async () => {
    const error = spyOn(console, 'error').mockImplementation(() => {})
    const exit = spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('exit')
    })

    try {
      await expect(run(appWith({}), ['home'])).rejects.toThrow('exit')
      expect(error).toHaveBeenCalledWith('No icon set installed. Install one, such as @iconify-json/tabler.')
    }
    finally {
      error.mockRestore()
      exit.mockRestore()
    }
  })
})
