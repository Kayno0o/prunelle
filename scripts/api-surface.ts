// The public API ratchet (#498): every export of each package's entry points, with its type as TypeScript prints it, recorded in scripts/api-surface.json.
// The check fails when the record is stale, and when a stable package lost an export or changed its type since the last tag without a `BREAKING CHANGE: <why>` or `API-change: <why>` line in a commit since then; experimental packages are recorded but not held.
//   bun scripts/api-surface.ts [--update]

import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fail, parse, runMain } from '@kaynooo/cli-kit'
import { Glob } from 'bun'
import ts from 'typescript'
import { isExperimentalPackage } from '../packages/prunelle/src/cli/check-tiers'
import { BREAKING_TRAILER } from './release-cadence'

const ROOT = resolve(import.meta.dir, '..')
const SNAPSHOT = 'scripts/api-surface.json'
// What the compiler's output imports, moved in lockstep with the compiler that writes it: never written by an app.
const INTERNAL_ENTRY_RE = /^\.\/internal\//

/** Each entry point (`prunelle/server`), then each of its exports and its type. */
export type Surface = Record<string, Record<string, string>>

// A property keyed by a unique symbol is named `__@htmlBrand@7517`, the number varying with the program: it is recorded as `[htmlBrand]`.
const SYMBOL_KEY_RE = /^__@([\w$]+)@\d+$/
const IMPORT_QUALIFIER_RE = /import\("[^"]*"\)\./g
const RETURN_TYPE_OF_RE = /=> ReturnType<\w+Mod\["\w+"\]>$/
const PRINT = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseFullyQualifiedType | ts.TypeFormatFlags.WriteArrayAsGenericType

/** The entry points of every workspace package an app imports, by specifier, to the file each resolves to. */
export function entryPoints(root: string): Map<string, string> {
  const entries = new Map<string, string>()
  for (const rel of new Glob('packages/*/package.json').scanSync(root)) {
    const pkg = JSON.parse(readFileSync(join(root, rel), 'utf8')) as { name: string, exports?: Record<string, unknown> }
    for (const [key, target] of Object.entries(pkg.exports ?? {})) {
      if (typeof target !== 'string' || !/\.tsx?$/.test(target) || INTERNAL_ENTRY_RE.test(key))
        continue
      entries.set(key === '.' ? pkg.name : `${pkg.name}${key.slice(1)}`, join(root, dirname(rel), target))
    }
  }
  return new Map([...entries].sort(([a], [b]) => a.localeCompare(b)))
}

function typeParameters(checker: ts.TypeChecker, params: readonly ts.TypeParameter[] | undefined, at: ts.Node): string {
  if (params === undefined || params.length === 0)
    return ''
  return `<${params.map((p) => {
    const constraint = p.getConstraint()
    const fallback = p.getDefault()
    return `${checker.typeToString(p)}${constraint ? ` extends ${checker.typeToString(constraint, at, PRINT)}` : ''}${fallback ? ` = ${checker.typeToString(fallback, at, PRINT)}` : ''}`
  }).join(', ')}>`
}

// An interface or a class, member by member, so a change to one member shows even where TypeScript prints the type by name.
function members(checker: ts.TypeChecker, type: ts.Type, at: ts.Node): string {
  const lines: string[] = []
  for (const signature of type.getCallSignatures())
    lines.push(checker.signatureToString(signature, at, PRINT))
  for (const signature of type.getConstructSignatures())
    lines.push(`new ${checker.signatureToString(signature, at, PRINT)}`)
  for (const info of checker.getIndexInfosOfType(type))
    lines.push(`[key: ${checker.typeToString(info.keyType)}]: ${checker.typeToString(info.type, at, PRINT)}`)
  for (const prop of checker.getPropertiesOfType(type)) {
    const optional = prop.flags & ts.SymbolFlags.Optional ? '?' : ''
    const readonly = prop.declarations?.some(d => ts.getCombinedModifierFlags(d) & ts.ModifierFlags.Readonly) ? 'readonly ' : ''
    lines.push(`${readonly}${prop.name.replace(SYMBOL_KEY_RE, '[$1]')}${optional}: ${checker.typeToString(checker.getTypeOfSymbolAtLocation(prop, at), at, PRINT)}`)
  }
  return `{ ${lines.join('; ')} }`
}

// A lazy wrapper written `(...): ReturnType<Mod["fn"]>` prints that annotation: recorded with the type it resolves to, so a change of `fn`'s return type shows.
function valueText(checker: ts.TypeChecker, type: ts.Type, at: ts.Node): string {
  const text = checker.typeToString(type, at, PRINT)
  const signatures = type.getCallSignatures()
  const returned = RETURN_TYPE_OF_RE.exec(text)
  if (signatures.length !== 1 || returned === null)
    return text
  return `${text.slice(0, returned.index)}=> ${checker.typeToString(checker.getReturnTypeOfSignature(signatures[0]!), at, PRINT)}`
}

function describeExport(checker: ts.TypeChecker, exported: ts.Symbol): string {
  const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported
  const at = symbol.declarations?.[0]
  if (at === undefined)
    return 'unknown'
  const parts: string[] = []
  const flags = symbol.flags
  if (flags & ts.SymbolFlags.Class) {
    const instance = checker.getDeclaredTypeOfSymbol(symbol) as ts.InterfaceType
    parts.push(`class${typeParameters(checker, instance.typeParameters, at)} ${members(checker, instance, at)} static ${members(checker, checker.getTypeOfSymbolAtLocation(symbol, at), at)}`)
  }
  else if (flags & ts.SymbolFlags.Value) {
    parts.push(`value: ${valueText(checker, checker.getTypeOfSymbolAtLocation(symbol, at), at)}`)
  }
  if (flags & ts.SymbolFlags.Interface && !(flags & ts.SymbolFlags.Class)) {
    const declared = checker.getDeclaredTypeOfSymbol(symbol) as ts.InterfaceType
    parts.push(`interface${typeParameters(checker, declared.typeParameters, at)} ${members(checker, declared, at)}`)
  }
  if (flags & ts.SymbolFlags.TypeAlias) {
    const declaration = symbol.declarations!.find(ts.isTypeAliasDeclaration)!
    const params = (declaration.typeParameters ?? []).map(p => checker.getTypeAtLocation(p) as ts.TypeParameter)
    parts.push(`type${typeParameters(checker, params, declaration)} = ${checker.typeToString(checker.getTypeAtLocation(declaration.type), declaration, PRINT | ts.TypeFormatFlags.InTypeAlias)}`)
  }
  // A name TypeScript cannot reach from the declaration prints as `import("prunelle/config").Name`: recorded as `Name`, so a moved import does not read as a change.
  return canonicalUnions(parts.join('\n').replace(IMPORT_QUALIFIER_RE, ''))
}

// TypeScript prints a union in the order it first met its members, which moves when an unrelated file is added.
// The text is recorded with every union sorted at each nesting level, a `|` inside a string literal left alone.
const OPENERS = '{(['
const CLOSERS = '})]'
const SEGMENT_SEPARATORS = [' : ', ': ', ' = ', ' extends ', ' ? ', '=> ']

interface Shape {
  /** Nesting depth of each character; a bracket itself sits at the depth outside it. */
  level: number[]
  /** True for a character inside a string literal, quotes included. */
  quoted: boolean[]
  /** True for a bracket that opens (`{ ( [ <`) or closes (`} ) ] >`) a group, the `>` of `=>` excluded. */
  opens: boolean[]
  closes: boolean[]
}

function shapeOf(text: string): Shape {
  const shape: Shape = { level: [], quoted: [], opens: [], closes: [] }
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (c === '"' || c === '`') {
      let end = i + 1
      while (end < text.length && text[end] !== c)
        end += text[end] === '\\' ? 2 : 1
      for (; i <= end && i < text.length; i++) {
        shape.level.push(depth)
        shape.quoted.push(true)
        shape.opens.push(false)
        shape.closes.push(false)
      }
      i--
      continue
    }
    const closes = CLOSERS.includes(c) || (c === '>' && text[i - 1] !== '=')
    const opens = OPENERS.includes(c) || c === '<'
    if (closes)
      depth--
    shape.level.push(depth)
    shape.quoted.push(false)
    shape.opens.push(opens)
    shape.closes.push(closes)
    if (opens)
      depth++
  }
  return shape
}

// `text` cut at each top-level occurrence of a separator, the separators kept so the pieces join back to the text.
function cutAtTop(text: string, separators: readonly string[]): { pieces: string[], cuts: string[] } {
  const { level, quoted } = shapeOf(text)
  const pieces: string[] = []
  const cuts: string[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const cut = level[i] === 0 && !quoted[i] ? separators.find(sep => text.startsWith(sep, i)) : undefined
    if (cut === undefined)
      continue
    pieces.push(text.slice(start, i))
    cuts.push(cut)
    start = i + cut.length
    i = start - 1
  }
  pieces.push(text.slice(start))
  return { pieces, cuts }
}

// The text with the inside of each top-level bracket group replaced by `inner` of it.
function mapGroups(text: string, inner: (inside: string) => string): string {
  const { level, opens, closes } = shapeOf(text)
  let out = ''
  let copied = 0
  for (let i = 0; i < text.length; i++) {
    if (!opens[i] || level[i] !== 0)
      continue
    let end = i + 1
    while (end < text.length && !(closes[end] && level[end] === 0))
      end++
    if (end === text.length)
      break
    out += `${text.slice(copied, i + 1)}${inner(text.slice(i + 1, end))}`
    copied = end
    i = end
  }
  return out + text.slice(copied)
}

// A group's members (properties, parameters, type arguments) one by one, their own spacing kept.
function canonicalGroup(inside: string): string {
  const { pieces, cuts } = cutAtTop(inside, [';', ','])
  return pieces.map((piece, i) => {
    const core = piece.trim()
    const at = piece.indexOf(core)
    return `${piece.slice(0, at)}${canonicalType(core)}${piece.slice(at + core.length)}${cuts[i] ?? ''}`
  }).join('')
}

function canonicalType(text: string): string {
  const { pieces, cuts } = cutAtTop(text, SEGMENT_SEPARATORS)
  return pieces.map((segment, i) => {
    const members = cutAtTop(segment, [' | ']).pieces.map(member => mapGroups(member, canonicalGroup))
    return `${members.sort().join(' | ')}${cuts[i] ?? ''}`
  }).join('')
}

/** The recorded text of a type with the members of each union in sorted order. */
export function canonicalUnions(text: string): string {
  return text.split('\n').map(canonicalType).join('\n')
}

const NAMED_TYPE = ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Class

// `type A11yMod = typeof import('../a11y/index')`, which a lazy wrapper reads its types through: the types it reaches are recorded, not the alias.
const isModuleAlias = (symbol: ts.Symbol): boolean => symbol.declarations?.some(d => ts.isTypeAliasDeclaration(d) && ts.isImportTypeNode(d.type) && d.type.isTypeOf) === true

// The workspace's own interfaces, type aliases and classes that `symbol`'s declarations name in their types, function bodies and variable values left out.
function namedTypesUsed(checker: ts.TypeChecker, symbol: ts.Symbol, root: string): ts.Symbol[] {
  const found: ts.Symbol[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isBlock(node))
      return
    if (ts.isVariableDeclaration(node) && node.type !== undefined)
      return visit(node.type)
    const name = ts.isTypeReferenceNode(node) ? node.typeName : ts.isExpressionWithTypeArguments(node) ? node.expression : ts.isImportTypeNode(node) ? node.qualifier : undefined
    let used = name && checker.getSymbolAtLocation(name)
    if (used && used.flags & ts.SymbolFlags.Alias)
      used = checker.getAliasedSymbol(used)
    if (used && used.flags & NAMED_TYPE && !isModuleAlias(used) && used.declarations?.some(d => d.getSourceFile().fileName.startsWith(`${root}/packages/`) && !d.getSourceFile().fileName.includes('/node_modules/')))
      found.push(used)
    ts.forEachChild(node, visit)
  }
  for (const declaration of symbol.declarations ?? [])
    visit(declaration)
  return found
}

const sortedKeys = (record: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)))

/** The surface of every entry point under `root`, as TypeScript sees it with the repo's tsconfig; under `<package>/~`, the types of the package that no entry point exports but an export names, which an app meets in its editor and its errors. */
export function measureSurface(root: string): Surface {
  const entries = entryPoints(root)
  const config = ts.getParsedCommandLineOfConfigFile(join(root, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} })!
  const program = ts.createProgram([...entries.values()], { ...config.options, noEmit: true })
  const checker = program.getTypeChecker()
  const surface: Surface = {}
  const seen = new Set<ts.Symbol>()
  for (const [specifier, file] of entries) {
    const source = program.getSourceFile(file)
    const moduleSymbol = source && checker.getSymbolAtLocation(source)
    const exports: Record<string, string> = {}
    for (const symbol of moduleSymbol ? checker.getExportsOfModule(moduleSymbol) : []) {
      exports[symbol.name] = describeExport(checker, symbol)
      seen.add(symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol)
    }
    surface[specifier] = sortedKeys(exports)
  }
  const packageOfDir = new Map([...new Glob('packages/*/package.json').scanSync(root)].map(rel => [dirname(rel).slice('packages/'.length), (JSON.parse(readFileSync(join(root, rel), 'utf8')) as { name: string }).name]))
  const unexported: Surface = {}
  const queue = [...seen]
  for (let symbol = queue.pop(); symbol !== undefined; symbol = queue.pop()) {
    for (const used of namedTypesUsed(checker, symbol, root)) {
      if (seen.has(used))
        continue
      seen.add(used)
      queue.push(used)
      const dir = used.declarations![0]!.getSourceFile().fileName.slice(`${root}/packages/`.length).split('/')[0]!
      ;(unexported[`${packageOfDir.get(dir) ?? dir}/~`] ??= {})[used.name] = describeExport(checker, used)
    }
  }
  for (const [key, types] of Object.entries(unexported).sort(([a], [b]) => a.localeCompare(b)))
    surface[key] = sortedKeys(types)
  return surface
}

export interface SurfaceChange {
  entry: string
  name: string
  /** `extended`: an interface that kept every member and gained only optional ones, as a new config key does, or a function that gained only optional parameters at the end. */
  kind: 'removed' | 'changed' | 'extended' | 'added'
  /** False for an entry point of an experimental package, which may break in any minor. */
  held: boolean
}

const packageOf = (entry: string): string => entry.split('/').slice(0, entry.startsWith('@') ? 2 : 1).join('/')

const INTERFACE_RE = /^(interface(?:<.*?>)? )\{ (.*) \}$/s
const OPTIONAL_MEMBER_RE = /^(?:readonly )?[^\s:(<]+\?: /

const OPTIONAL_PARAM_RE = /^(?:[\w$]+\?: |\.\.\.)/

// The depth change `text[i]` makes: brackets of a nested type count, the `>` of an arrow does not.
const depthAt = (text: string, i: number): number => '{([<'.includes(text[i]!) ? 1 : '})]>'.includes(text[i]!) && text[i - 1] !== '=' ? -1 : 0

// `text` split at each `separator` outside any nested type: the members of `{ a; b }`, or the parameters of `(a, b)`.
function topLevel(text: string, separator: '; ' | ', '): string[] {
  const found: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < text.length; i++) {
    depth += depthAt(text, i)
    if (depth === 0 && text.startsWith(separator, i)) {
      found.push(text.slice(start, i))
      start = i + separator.length
    }
  }
  return [...found, text.slice(start)].filter(part => part !== '')
}

// The end of the bracket opening at `open`, or -1.
function closing(text: string, open: number): number {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    depth += depthAt(text, i)
    if (depth === 0)
      return i
  }
  return -1
}

// A function value as `value: <T>(a: A, b?: B) => R`, cut into its type parameters, its parameters and its return type; undefined for any other shape, overloads included.
function signatureOf(text: string): { generics: string, params: string[], returns: string } | undefined {
  const PREFIX = 'value: '
  if (!text.startsWith(PREFIX))
    return undefined
  const genericsEnd = text[PREFIX.length] === '<' ? closing(text, PREFIX.length) : PREFIX.length - 1
  const open = genericsEnd + 1
  const close = text[open] === '(' ? closing(text, open) : -1
  if (genericsEnd === -1 || close === -1 || !text.startsWith(' => ', close + 1))
    return undefined
  return { generics: text.slice(PREFIX.length, open), params: topLevel(text.slice(open + 1, close), ', '), returns: text.slice(close + 5) }
}

// True when `now` is the function `was` with optional parameters added at the end and nothing else changed.
function onlyOptionalParamsAdded(was: string, now: string): boolean {
  const before = signatureOf(was)
  const after = signatureOf(now)
  if (before === undefined || after === undefined || before.generics !== after.generics || before.returns !== after.returns)
    return false
  return before.params.every((param, i) => after.params[i] === param) && after.params.slice(before.params.length).every(param => OPTIONAL_PARAM_RE.test(param))
}

// True when `now` is the interface `was` with optional members added and nothing else changed.
function onlyOptionalAdded(was: string, now: string): boolean {
  const before = INTERFACE_RE.exec(was)
  const after = INTERFACE_RE.exec(now)
  if (before === null || after === null || before[1] !== after[1])
    return false
  const kept = new Set(topLevel(before[2]!, '; '))
  const members = topLevel(after[2]!, '; ')
  return [...kept].every(member => members.includes(member)) && members.every(member => kept.has(member) || OPTIONAL_MEMBER_RE.test(member))
}

/** What differs from `before` to `after`, entry by entry and export by export. */
export function surfaceChanges(before: Surface, after: Surface): SurfaceChange[] {
  const changes: SurfaceChange[] = []
  for (const entry of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const held = !isExperimentalPackage(packageOf(entry))
    const was = before[entry] ?? {}
    const now = after[entry] ?? {}
    for (const name of new Set([...Object.keys(was), ...Object.keys(now)])) {
      if (was[name] === now[name])
        continue
      const kind = was[name] === undefined ? 'added' : now[name] === undefined ? 'removed' : onlyOptionalAdded(was[name], now[name]) || onlyOptionalParamsAdded(was[name], now[name]) ? 'extended' : 'changed'
      changes.push({ entry, name, kind, held })
    }
  }
  return changes
}

// A change the ratchet cannot tell from a break, as a required member added to a type the app only receives, accepted as no break by a commit message line `API-change: <why>`.
const API_CHANGE_TRAILER = /^API-change:[ \t]*\S/m

/** True when the commit messages `log` account for a changed stable export, as a break or as none. */
export function announced(log: string): boolean {
  return BREAKING_TRAILER.test(log) || API_CHANGE_TRAILER.test(log)
}

/** The changes that break an app on a stable package: an export gone or its type changed, other than by an optional member. */
export function breakingChanges(changes: readonly SurfaceChange[]): SurfaceChange[] {
  return changes.filter(change => change.held && (change.kind === 'removed' || change.kind === 'changed'))
}

function git(args: string[]): string | undefined {
  const proc = Bun.spawnSync(['git', ...args], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' })
  return proc.exitCode === 0 ? proc.stdout.toString() : undefined
}

const changeLine = (change: SurfaceChange): string => `  ${change.entry} ${change.name}: ${change.kind}`
const USAGE = 'bun scripts/api-surface.ts [--update]: fails when scripts/api-surface.json is stale, or when a stable package broke its API since the last tag without a BREAKING CHANGE line'

if (import.meta.main) {
  process.exitCode = await runMain({
    name: 'api-surface',
    usage: false,
    run: async (args) => {
      const { values } = parse(args, USAGE, {
        update: { type: 'boolean', description: `record the current exports in ${SNAPSHOT}, to commit with the change that moved them` },
      }, { exits: [[0, 'the record is current and no stable API broke unannounced'], [1, 'the record is stale, or a stable API broke since the last tag with no BREAKING CHANGE line'], [2, 'a usage error']] })
      const current = measureSurface(ROOT)
      const file = join(ROOT, SNAPSHOT)
      if (values.update === true) {
        await Bun.write(file, `${JSON.stringify(current, null, 2)}\n`)
        console.log(`wrote ${SNAPSHOT}`)
        return 0
      }
      const recorded = (await Bun.file(file).exists()) ? await Bun.file(file).json() as Surface : {}
      const stale = surfaceChanges(recorded, current)
      if (stale.length > 0) {
        console.error(stale.map(changeLine).join('\n'))
        return fail(`${SNAPSHOT} does not match the exports: ${stale.length} differ`, 1, `record them with \`bun run check:api --update\` and commit ${SNAPSHOT} with the change; a removed or changed export of a stable package also needs a \`BREAKING CHANGE: <why>\` or \`API-change: <why>\` line in its commit message`)
      }
      const tag = git(['describe', '--tags', '--abbrev=0'])?.trim()
      const atTag = tag && git(['show', `${tag}:${SNAPSHOT}`])
      if (!atTag) {
        console.log(`✓ api surface recorded (${Object.keys(current).length} entry points); no tag records one yet, so nothing is compared`)
        return 0
      }
      const broken = breakingChanges(surfaceChanges(JSON.parse(atTag) as Surface, current))
      if (broken.length > 0 && !announced(git(['log', `${tag}..HEAD`, '--format=%B']) ?? '')) {
        console.error(broken.map(changeLine).join('\n'))
        return fail(`${broken.length} export${broken.length === 1 ? '' : 's'} of a stable package changed since ${tag}`, 1, 'restore them, or say why in a commit message line: `BREAKING CHANGE: <why>` when an app has to change, which the release notes list and which makes the next release a minor, or `API-change: <why>` when none has to (a member added to a type the app only receives, a type printed another way)')
      }
      console.log(`✓ api surface recorded (${Object.keys(current).length} entry points)${broken.length > 0 ? `, ${broken.length} change${broken.length === 1 ? '' : 's'} since ${tag} accounted for by a commit message` : ''}`)
      return 0
    },
  })
}
