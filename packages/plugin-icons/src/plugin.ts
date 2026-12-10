/// <reference path="./ambient.d.ts" />
// The build side of @prunellejs/icons: resolves `~icons/<set>/<name>` imports to inline SVG data at compile time, and adds `prunelle icons-find`.
// The reference above types those imports in every app registering icons() in prunelle.config.ts.

import type { BunPlugin } from 'bun'
import type { PrunellePlugin } from 'prunelle/config'
import type { IconLookup } from './diagnose'
import type { IconSet } from './types'
import type { SvgDirSet } from './svg-dir'
import { existsSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { definePlugin } from 'prunelle/config'
import { iconData } from './icon-data'
import { iconProblem } from './diagnose'
import { iconsFind } from './find'
import { licenceProblem } from './licence'
import { installedPrefixes, isSetPrefix, setFile, setInfo } from './sets'
import { readSvgDir } from './svg-dir'

declare module 'prunelle/config' {
  interface PrunellePluginRules {
    'icons/licence': true
  }
}

const ICON_SPEC_RE = /^~icons\/([^/]+)\/(.+)$/
const SEARCH_ENTRY_RE = /^@prunellejs\/icons\/search$/
const SELF_CLOSING_RE = /<([a-z][\w:-]*)([^<>]*?)\s*\/>/gi
const LOCAL_DIR = 'src/icons'

type ParseSync = typeof import('oxc-parser').parseSync

// Loaded only during `prunelle check`, never at server runtime, so `prunelle build --compile` never bundles oxc-parser's native binding (#538).
async function loadParseSync(): Promise<ParseSync> {
  const specifier = ['oxc', 'parser'].join('-')
  return (await import(specifier) as typeof import('oxc-parser')).parseSync
}

// The ~icons specifiers a file imports or loads with a literal import(), each with the offset of its opening quote, the first time it is imported; one only spelled in a string or a comment is left out. A file that does not parse is left to the typecheck.
function importedIcons(code: string, file: string, parseSync: ParseSync): { specifier: string, offset: number }[] {
  const { module, errors } = parseSync(file, code)
  if (errors.length > 0)
    return []
  const requests = [
    ...module.staticImports.map(i => ({ specifier: i.moduleRequest.value, offset: i.moduleRequest.start })),
    ...module.dynamicImports.map(i => ({ specifier: code.slice(i.moduleRequest.start + 1, i.moduleRequest.end - 1), offset: i.moduleRequest.start })),
  ]
  const first = new Map<string, number>()
  for (const { specifier, offset } of requests.sort((a, b) => a.offset - b.offset)) {
    if (specifier.startsWith('~icons/') && !first.has(specifier))
      first.set(specifier, offset)
  }
  return [...first].map(([specifier, offset]) => ({ specifier, offset }))
}

// Spells `<path d="…"/>` as `<path d="…"></path>`, the way a browser serializes SVG, so hydrating an island finds the server's body unchanged and keeps its nodes.
function withEndTags(body: string): string {
  return body.replace(SELF_CLOSING_RE, '<$1$2></$1>')
}

export interface IconsPluginOptions {
  /** Optional preloaded custom icon sets keyed by prefix (e.g. `{ custom: mySet }`). */
  sets?: Record<string, IconSet> | undefined
  /** Folders of `.svg` files read as sets, keyed by prefix, relative to the app root (e.g. `{ brand: 'assets/brand' }`). `src/icons` is the set `local` unless named here. */
  dirs?: Record<string, string> | undefined
  /** Installed Iconify set prefixes whose licence terms the app has already satisfied (e.g. credited on the legal notice page), silencing `[icons/licence]`. */
  credited?: readonly string[] | undefined
}

interface PluginLookup extends IconLookup {
  /** Each folder set's absolute folder, keyed by prefix. */
  dirs: Map<string, string>
  /** The folder set of `prefix`, with the files that are not icons. */
  dirSet: (prefix: string) => Promise<SvgDirSet | undefined>
}

function svgDirs(root: string, dirs: Record<string, string> = {}): Map<string, string> {
  const local = resolve(root, LOCAL_DIR)
  const named = Object.entries(dirs).map(([prefix, dir]): [string, string] => [prefix, resolve(root, dir)])
  return new Map(named.some(([, dir]) => dir === local) ? named : [['local', local], ...named])
}

function lineAndColumn(code: string, offset: number): string {
  const before = code.slice(0, offset).split('\n')
  return `${before.length}:${before.at(-1)!.length + 1}`
}

export function icons(options: IconsPluginOptions = {}): PrunellePlugin {
  // The in-flight read of each installed set, keyed by (root, prefix) so two apps sharing one plugin instance do not collide; a set not installed is looked for again next time.
  const cache = new Map<string, Promise<IconSet | undefined>>()
  const installedSet = (root: string, prefix: string): Promise<IconSet | undefined> => {
    const provided = options.sets?.[prefix]
    if (provided !== undefined)
      return Promise.resolve(provided)
    const key = `${root}\0${prefix}`
    let set = cache.get(key)
    if (set === undefined) {
      const file = setFile(prefix, root)
      if (file === undefined)
        return Promise.resolve(undefined)
      set = Bun.file(file).json() as Promise<IconSet>
      cache.set(key, set)
    }
    return set
  }
  // Folder sets are read again by each build, so `prunelle dev` sees an edited file.
  const lookupIn = (root: string): PluginLookup => {
    const absRoot = resolve(root)
    const dirs = svgDirs(absRoot, options.dirs)
    if (options.sets?.local !== undefined && options.dirs?.local === undefined)
      dirs.delete('local')
    const dirSets = new Map<string, Promise<SvgDirSet | undefined>>()
    const dirSet = (prefix: string): Promise<SvgDirSet | undefined> => {
      let read = dirSets.get(prefix)
      if (read === undefined) {
        const dir = dirs.get(prefix)
        read = dir === undefined ? Promise.resolve(undefined) : readSvgDir(prefix, dir)
        dirSets.set(prefix, read)
      }
      return read
    }
    return {
      dirs,
      dirSet,
      set: async prefix => dirs.has(prefix) ? (await dirSet(prefix))?.set : await installedSet(absRoot, prefix),
      prefixes: () => [...new Set([...Object.keys(options.sets ?? {}), ...[...dirs].filter(([, dir]) => existsSync(dir)).map(([prefix]) => prefix), ...installedPrefixes(absRoot)])],
    }
  }

  // Why the icon `name` of a folder set cannot load, naming its file; undefined when it is no folder set or its file is fine.
  async function fileProblem(lookup: PluginLookup, root: string, prefix: string, name: string): Promise<{ file: string, problem: string } | undefined> {
    const problem = (await lookup.dirSet(prefix))?.problems.get(name)
    return problem === undefined ? undefined : { file: relative(root, join(lookup.dirs.get(prefix)!, `${name}.svg`)), problem }
  }

  return definePlugin({
    name: '@prunellejs/icons',
    async check(ctx) {
      const lookup = lookupIn(ctx.root)
      for (const [prefix, dir] of Object.entries(options.dirs ?? {})) {
        if (!isSetPrefix(prefix))
          ctx.error(`@prunellejs/icons: "${prefix}" in icons({ dirs }) is not an icon set name: name it in lowercase words joined by dashes, such as brand.`)
        else if (!existsSync(lookup.dirs.get(prefix)!))
          ctx.error(`@prunellejs/icons: icons({ dirs }) reads the set "${prefix}" from ${dir}, which does not exist.`)
      }
      for (const prefix of lookup.dirs.keys()) {
        const dirSet = await lookup.dirSet(prefix)
        for (const [name, problem] of dirSet?.problems ?? [])
          ctx.error(`${relative(ctx.root, join(lookup.dirs.get(prefix)!, `${name}.svg`))}:1:1: error: @prunellejs/icons: this file ${problem}.`)
      }
      // Where each installed set is first imported, for the one warning its licence may need.
      const firstImport = new Map<string, string>()
      const files = [...new Bun.Glob('src/**/*.{ts,tsx,mts}').scanSync({ cwd: ctx.root })].sort()
      const parseSync = files.length > 0 ? await loadParseSync() : undefined
      for (const file of files) {
        const code = await Bun.file(join(ctx.root, file)).text()
        for (const { specifier, offset } of importedIcons(code, file, parseSync!)) {
          const [, prefix, name] = ICON_SPEC_RE.exec(specifier) ?? []
          if (prefix === undefined || name === undefined)
            continue
          // A broken file is reported once above, not at each import.
          if (await fileProblem(lookup, ctx.root, prefix, name) !== undefined)
            continue
          const at = `${file}:${lineAndColumn(code, offset)}`
          const problem = await iconProblem(prefix, name, '', lookup)
          if (problem !== undefined)
            ctx.error(`${at}: error: @prunellejs/icons: ${problem}`)
          else if (!lookup.dirs.has(prefix) && options.sets?.[prefix] === undefined && !firstImport.has(prefix))
            firstImport.set(prefix, at)
        }
      }
      const credited = new Set(options.credited ?? [])
      for (const [prefix, at] of firstImport) {
        if (credited.has(prefix))
          continue
        const licence = licenceProblem(prefix, await setInfo(prefix, ctx.root))
        if (licence !== undefined)
          ctx.warn(`${at}: warning: [icons/licence] ${licence.detail}: ${licence.fix}.`)
      }
    },
    watchPaths: root => [...lookupIn(root).dirs.values()],
    bunPlugins: ({ root, target }): BunPlugin[] => [{
      name: 'prunelle-icons',
      setup(b) {
        const lookup = lookupIn(root)
        if (target === 'client') {
          b.onResolve({ filter: SEARCH_ENTRY_RE }, (args) => {
            throw new Error(`@prunellejs/icons: ${relative(root, args.importer)} imports @prunellejs/icons/search into an island, which would ship its 1.7 MB word table to the browser. Search on the server instead, in a route or an action.`)
          })
        }
        // The first file importing each icon, for an error to name it.
        const importers = new Map<string, string>()
        b.onResolve({ filter: ICON_SPEC_RE }, (args) => {
          if (!importers.has(args.path))
            importers.set(args.path, relative(root, args.importer))
          return { path: args.path, namespace: 'prunelle-icon' }
        })

        b.onLoad({ filter: /.*/, namespace: 'prunelle-icon' }, async (args) => {
          const [, prefix, name] = ICON_SPEC_RE.exec(args.path)!
          const set = await lookup.set(prefix!)
          const data = set === undefined ? undefined : iconData(set, name!)
          if (data === undefined) {
            const broken = await fileProblem(lookup, root, prefix!, name!)
            if (broken !== undefined)
              throw new Error(`@prunellejs/icons: ${broken.file}, imported by ${importers.get(args.path)}, ${broken.problem}.`)
            throw new Error(`@prunellejs/icons: ${await iconProblem(prefix!, name!, `, imported by ${importers.get(args.path)}`, lookup)}`)
          }

          return {
            contents: `export default ${JSON.stringify(target === 'client' ? { ...data, body: withEndTags(data.body) } : data)};\n`,
            loader: 'js',
          }
        })
      },
    }],
    commands: {
      'icons-find': async (args, root) => await iconsFind(args, lookupIn(root)),
    },
  })
}
