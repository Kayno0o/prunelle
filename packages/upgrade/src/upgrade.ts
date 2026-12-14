// Moves an app written for kay v2 (`@kayjs/kay`) onto prunelle: its dependencies, config file, imports, the names it imports and the names the browser receives.

import type { Dirent } from 'node:fs'
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { checkSeoMovedOptions, moveImagesPluginImports } from './moved'
import { dropRegionsPlugin, renameKayNames } from './names'
import { PRUNELLE_VERSION, prunelleEntry } from './prunelle'
import { parseTsx, walk } from './syntax'

const pkg = { version: PRUNELLE_VERSION }
const relPosix = (from: string, to: string): string => relative(from, to).replaceAll('\\', '/')
const isNotSourceDir = (name: string): boolean => name === 'node_modules' || name === 'dist' || name.startsWith('.')

export interface UpgradeResult {
  /** Root-relative files rewritten, moved (`from -> to`) or removed. */
  changed: string[]
  /** `file:line: what` for each step left for the developer. */
  manual: string[]
}

// The kay v2 packages, which only ever named kay v2, so they are renamed in any app.
const PACKAGE_RULES: [RegExp, string][] = [
  // A kay v2 version written beside a package, as notes do, names no prunelle release: the current one replaces it.
  [/(@kayjs\/[\w-]+)@[\^~]?2\.\d+\.\d+[\w.-]*/g, `$1@^${pkg.version}`],
  [/@kayjs\/kay(?![\w-])/g, 'prunelle'],
  [/@kayjs\//g, '@prunellejs/'],
]
// The specifiers and file names every kind of file may name; past the packages, kay v1 used the same names, so an app already on prunelle keeps them.
const PATH_RULES: [RegExp, string][] = [
  ...PACKAGE_RULES,
  [/\.kay-(cache|dev)\b/g, '.prunelle-$1'],
  [/\bkay\.config\b/g, 'prunelle.config'],
  [/\bkay v2\b/gi, 'prunelle'],
]
// The names prunelle's UI sent the browser before #383, which an app already on prunelle may still hold.
const PRUNELLE_WIRE_RULES: [RegExp, string][] = [
  [/\bdata-kui-fallback\b/g, 'data-pru-fallback'],
  [/@layer\b([^{;]*)\bkui\b/g, '@layer$1pru-ui'],
  [/\bkui-sr-only\b/g, 'pru-sr-only'],
]
// The names kay sent the browser, as app code and styles may spell them.
const WIRE_RULES: [RegExp, string][] = [
  [/\bdata-kay-/g, 'data-pru-'],
  [/\bx-kay-/gi, 'x-pru-'],
  [/\/_kay\//g, '/_pru/'],
  [/\bkay-(island|slot|s)\b/g, 'pru-$1'],
  [/\bkay:(consent|navigate|region)\b/g, 'pru:$1'],
  [/\bkay_(session|consent)\b/g, 'pru_$1'],
  ...PRUNELLE_WIRE_RULES,
]
// The kay CLI where a script, build, CI or agent file runs it, after a runner or before one of its commands, so a user, label or prose named kay stays (#142, #165).
const KAY_COMMAND = String.raw`(?:new|check|inspect|docs|render|mcp|dev|build|eco|a11y|start|upgrade|test|[a-z]+-[a-z-]+)(?![\w:-])`
const RUN_CLI_RULES: [RegExp, string][] = [
  [/(?<=\b(?:bunx|npx|bun(?:\s+(?:x|run))?)\s+|"bunx",\s*")kay(?![\w.:/-])/g, 'prunelle'],
  [new RegExp(String.raw`(?<![\w.@/-])kay(?=(?:\s+|",\s*")${KAY_COMMAND})`, 'g'), 'prunelle'],
]

const SOURCE_FILE_RE = /\.(?:tsx?|mts)$/
const STYLE_OR_SCRIPT_RE = /\.(?:css|js|mjs)$/
const TSCONFIG_FILE_RE = /^tsconfig(?:\.[\w-]+)?\.json$/
const CONFIG_FILE_RE = /^(?:tsconfig(?:\.[\w-]+)?\.json|bunfig\.toml|\.gitignore|\.dockerignore)$/
const BUILD_FILE_RE = /^(?:Dockerfile(?:\.[\w-]+)?|[\w-]+\.Dockerfile|[Jj]ustfile|Makefile|(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml)$/
// The agent instructions `prunelle new` writes, which name the llms.txt to read and the CLI to run (#42).
const AGENT_FILE_RE = /^(?:AGENTS|CLAUDE)\.md$/
const CI_DIRS = ['.forgejo/workflows', '.github/workflows', '.gitea/workflows']
const CACHE_DIRS = ['.kay-cache', '.kay-dev']
const PRUNELLE_SOURCE_RE = /^prunelle(\/.*)?$/
const NPM_KAY_ALIAS_RE = /^npm:(@kayjs\/[\w-]+)(?:@.*)?$/
const ESCAPE_RE = /[.*+?^${}()|[\]\\]/g
const GITIGNORE_CACHE_RE = /(?:^|\/)\.prunelle-cache(?:\/|$|\s)/m
const GITIGNORE_TYPES_RE = /prunelle-(?:\*|routes)\.d\.ts/
// A prunelle release named in a tarball URL, as a private registry serves it.
const TARBALL_VERSION_RE = /-(\d+\.\d+\.\d+[\w.-]*)\.tgz$/
const RANGE_VERSION_RE = /^([\^~]?)(\d+\.\d+\.\d+[\w.-]*)$/
const PARSE_LOC_RE = /:(\d+):\d+:\s*error:\s*(?:prunelle compiler:\s*)?([^\n]+)/

const apply = (text: string, rules: readonly [RegExp, string][]): string => rules.reduce((out, [re, to]) => out.replace(re, to), text)

function formatParseManual(file: string, err: unknown, action: string): string {
  const msg = err instanceof Error ? err.message : String(err)
  const match = PARSE_LOC_RE.exec(msg)
  const line = match?.[1] ?? '1'
  const reason = match?.[2]?.trim() ?? msg.split('\n', 1)[0]!.trim()
  return `${file}:${line}: ${reason} — ${action}.`
}

/** Why `root` is no app to upgrade: neither on kay nor prunelle, nor a workspace holding one; undefined when it is one. */
export function notAnApp(root: string): string | undefined {
  if (hasKayOrPrunelle(root) || existsSync(join(root, 'kay.config.ts')) || existsSync(join(root, 'prunelle.config.ts')) || workspaceMembers(root).some(m => hasKayOrPrunelle(join(root, m))))
    return undefined
  const manifest = existsSync(join(root, 'package.json')) ? 'its package.json names neither @kayjs/kay nor prunelle' : 'it has no package.json'
  return `${root} is not a kay v2 app: ${manifest}, and it has no kay.config.ts`
}

/** Rewrites the app at `root` in place, and each package its bun workspace lists; installing the renamed dependencies is the caller's job. */
export function upgradeProject(root: string): UpgradeResult {
  return upgradeDir(root)
}

/** Whether `root`, or a package its workspace lists, is still on kay v2: a kay.config.ts or a dependency on an `@kayjs/*` package. */
export function isOnKay(root: string, aliases: ReadonlyMap<string, string> = kayAliases(root)): boolean {
  if (existsSync(join(root, 'kay.config.ts')) || aliases.size > 0 || dependsOnKay(root))
    return true
  return workspaceMembers(root).some(member => isOnKay(join(root, member)))
}

function upgradeDir(root: string, inheritedAliases?: ReadonlyMap<string, string>): UpgradeResult {
  const v1 = kayV1Dependency(root)
  if (v1 !== undefined)
    return { changed: [], manual: [`package.json:1: ${v1} is kay v1: prunelle upgrade moves kay v2 apps, so this one is left as it is.`] }
  const aliases = kayAliases(root, inheritedAliases)
  const isApp = hasKayOrPrunelle(root)
  // An app already on prunelle that still names kay names kay v1 or the rename itself, so only the `@kayjs/*` packages move.
  const onPrunelle = !isOnKay(root, aliases) && (isApp || workspaceMembers(root).some(m => hasKayOrPrunelle(join(root, m))))
  const pathRules = onPrunelle ? PACKAGE_RULES : PATH_RULES
  const cliRules = onPrunelle ? [] : RUN_CLI_RULES
  const wireRules = onPrunelle ? PRUNELLE_WIRE_RULES : WIRE_RULES
  const changed: string[] = []
  const manual: string[] = []
  const write = (file: string, before: string, after: string): void => {
    if (after === before)
      return
    writeFileSync(join(root, file), after)
    changed.push(file)
  }
  moveConfig(root, changed, manual)
  for (const file of rootFiles(root)) {
    const text = readFileSync(join(root, file), 'utf8')
    if (file === 'package.json')
      write(file, text, upgradePackageJson(text, pathRules, cliRules))
    else if (TSCONFIG_FILE_RE.test(file))
      write(file, text, upgradeTsconfig(text, aliases))
    else if (file === '.gitignore')
      write(file, text, upgradeGitignore(text, isApp, pathRules))
    else if (CONFIG_FILE_RE.test(file))
      write(file, text, apply(text, pathRules))
    else if (BUILD_FILE_RE.test(file) || AGENT_FILE_RE.test(file))
      write(file, text, apply(apply(text, pathRules), cliRules))
  }
  for (const dir of CI_DIRS) {
    if (!existsSync(join(root, dir)))
      continue
    for (const name of readdirSync(join(root, dir), { withFileTypes: true }).filter(e => e.isFile()).map(e => e.name).sort()) {
      const file = `${dir}/${name}`
      const text = readFileSync(join(root, file), 'utf8')
      write(file, text, apply(apply(text, pathRules), cliRules))
    }
  }
  const publicDir = configuredPublicDir(root)
  for (const file of sourceFiles(root, publicDir)) {
    const text = readFileSync(join(root, file), 'utf8')
    let renamed = text
    if (SOURCE_FILE_RE.test(file)) {
      try {
        renamed = renameKayNames(file, text, aliases)
      }
      catch (err) {
        manual.push(formatParseManual(file, err, 'fix the syntax error and re-run prunelle upgrade'))
        continue
      }
    }
    let next = apply(apply(renamed, pathRules), wireRules)
    if (file === 'prunelle.config.ts') {
      try {
        next = dropRegionsPlugin(file, next, manual)
      }
      catch (err) {
        manual.push(formatParseManual(file, err, 'fix the syntax error and re-run prunelle upgrade'))
      }
    }
    if (SOURCE_FILE_RE.test(file)) {
      try {
        next = moveImagesPluginImports(file, next)
        checkSeoMovedOptions(file, next, manual)
      }
      catch (err) {
        manual.push(formatParseManual(file, err, 'fix the syntax error and re-run prunelle upgrade'))
      }
    }
    write(file, text, next)
    if (SOURCE_FILE_RE.test(file) && next !== text)
      checkImports(file, next, manual)
  }
  for (const dir of CACHE_DIRS) {
    if (existsSync(join(root, dir))) {
      rmSync(join(root, dir), { recursive: true, force: true })
      changed.push(`${dir}/`)
    }
  }
  // A member on neither kay nor prunelle, a plain Bun app or a tool, has nothing to move; one already on prunelle may keep names an earlier upgrade missed.
  for (const member of workspaceMembers(root).filter(m => hasKayOrPrunelle(join(root, m)))) {
    const res = upgradeDir(join(root, member), aliases)
    changed.push(...res.changed.map(file => `${member}/${file}`))
    manual.push(...res.manual.map(line => `${member}/${line}`))
  }
  return { changed: changed.sort(), manual }
}

const DEP_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
const V1_RANGE_RE = /^[~^>=\s]*1\./

const KAY_OR_PRUNELLE_RE = /^(?:npm:)?(?:@kayjs\/|prunelle(?:@|$)|@prunellejs\/)/

function hasKayOrPrunelle(root: string): boolean {
  if (!existsSync(join(root, 'package.json')))
    return false
  const json = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>
  return DEP_FIELDS.some(field => Object.entries(json[field] ?? {}).some(([name, range]) => KAY_OR_PRUNELLE_RE.test(name) || KAY_OR_PRUNELLE_RE.test(range)))
}

function dependsOnKay(root: string): boolean {
  if (!existsSync(join(root, 'package.json')))
    return false
  const json = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>
  return DEP_FIELDS.some(field => Object.entries(json[field] ?? {}).some(([name, version]) => kayTargetPackage(name, version) !== undefined))
}

function kayTargetPackage(name: string, version: string): string | undefined {
  if (name.startsWith('@kayjs/'))
    return apply(name, PATH_RULES)
  const match = NPM_KAY_ALIAS_RE.exec(version)
  return match === null ? undefined : apply(match[1]!, PATH_RULES)
}

function kayAliases(root: string, inherited?: ReadonlyMap<string, string>): Map<string, string> {
  const aliases = new Map<string, string>(inherited)
  if (!existsSync(join(root, 'package.json')))
    return aliases
  const json = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>
  for (const field of DEP_FIELDS) {
    for (const [name, version] of Object.entries(json[field] ?? {})) {
      if (name.startsWith('@kayjs/'))
        continue
      const match = NPM_KAY_ALIAS_RE.exec(version)
      if (match !== null)
        aliases.set(name, apply(match[1]!, PATH_RULES))
    }
  }
  return aliases
}

function upgradeTsconfig(text: string, aliases: ReadonlyMap<string, string>): string {
  let out = apply(text, PATH_RULES)
  for (const [alias, target] of aliases) {
    const escaped = alias.replace(ESCAPE_RE, '\\$&')
    if (target === 'prunelle')
      out = out.replace(new RegExp(`("jsxImportSource"\\s*:\\s*")${escaped}(")`, 'g'), `$1${target}$2`)
    out = out.replace(/"types"\s*:\s*\[[^\]]*\]/g, block =>
      block.replace(new RegExp(`"${escaped}((?:/[^"]*)?)"`, 'g'), `"${target}$1"`))
  }
  return out
}

// An app ignores the cache prunelle builds in and the type files it writes into src/, as the templates do.
function upgradeGitignore(text: string, isApp: boolean, rules: readonly [RegExp, string][]): string {
  let next = apply(text, rules)
  if (!isApp)
    return next
  const eol = next.includes('\r\n') ? '\r\n' : '\n'
  for (const [re, line] of [[GITIGNORE_CACHE_RE, '.prunelle-cache/'], [GITIGNORE_TYPES_RE, 'src/prunelle-*.d.ts']] as const) {
    if (!re.test(next))
      next = `${next}${next === '' || next.endsWith('\n') ? '' : eol}${line}${eol}`
  }
  return next
}

// Reads `publicDir` statically from prunelle.config.ts (or kay.config.ts) so built scripts in `public/` are left alone (#43).
function configuredPublicDir(root: string): string {
  const file = existsSync(join(root, 'prunelle.config.ts'))
    ? 'prunelle.config.ts'
    : existsSync(join(root, 'kay.config.ts')) ? 'kay.config.ts' : undefined
  if (file === undefined)
    return resolve(root, 'public')
  let program: ReturnType<typeof parseTsx>
  try {
    program = parseTsx(file, readFileSync(join(root, file), 'utf8'))
  }
  catch (err) {
    void err
    return resolve(root, 'public')
  }
  let value: string | undefined
  walk(program.body, (node) => {
    if (value !== undefined)
      return false
    if (node.type === 'Property' && !node.computed && node.key.type === 'Identifier' && node.key.name === 'publicDir') {
      if (node.value.type === 'Literal' && typeof node.value.value === 'string')
        value = node.value.value
      else if (node.value.type === 'TemplateLiteral' && node.value.expressions.length === 0)
        value = node.value.quasis[0]?.value.cooked ?? node.value.quasis[0]?.value.raw
    }
    return true
  })
  return resolve(root, value ?? 'public')
}

// kay's core at a 1.x range, as `@kayjs/kay` or an `npm:@kayjs/kay@` alias: an app of `.kay` files prunelle cannot take.
function kayV1Dependency(root: string): string | undefined {
  if (!existsSync(join(root, 'package.json')))
    return undefined
  const json = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>
  for (const field of DEP_FIELDS) {
    for (const [name, range] of Object.entries(json[field] ?? {})) {
      if (name === '@kayjs/kay' && V1_RANGE_RE.test(range))
        return `${name}@${range}`
      if (range.startsWith('npm:@kayjs/kay@') && V1_RANGE_RE.test(range.slice('npm:@kayjs/kay@'.length)))
        return `${name}: ${range}`
    }
  }
  return undefined
}

// The folders the root package.json lists as `workspaces`, an array of globs or `{ packages }`.
function workspaceMembers(root: string): string[] {
  if (!existsSync(join(root, 'package.json')))
    return []
  const { workspaces } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { workspaces?: string[] | { packages?: string[] } }
  const patterns = Array.isArray(workspaces) ? workspaces : workspaces?.packages ?? []
  const members = new Set<string>()
  for (const pattern of patterns) {
    for (const file of new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: root })) {
      if (!file.split('/').includes('node_modules'))
        members.add(dirname(file))
    }
  }
  return [...members].sort()
}

function moveConfig(root: string, changed: string[], manual: string[]): void {
  if (!existsSync(join(root, 'kay.config.ts')))
    return
  if (existsSync(join(root, 'prunelle.config.ts'))) {
    manual.push('kay.config.ts:1: prunelle.config.ts exists too: merge kay.config.ts into it, then delete it.')
    return
  }
  renameSync(join(root, 'kay.config.ts'), join(root, 'prunelle.config.ts'))
  changed.push('kay.config.ts -> prunelle.config.ts')
}

function rootFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).filter(e => e.isFile()).map(e => e.name).sort()
}

// The entries of `dir`, none for a folder the user cannot read: a container's data, never source they edit.
function readableEntries(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
  }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EACCES' || (err as NodeJS.ErrnoException).code === 'EPERM')
      return []
    throw err
  }
}

// A folder holding its own package.json is another package, upgraded on its own; `publicDir` holds built static files left untouched (#43).
function sourceFiles(root: string, publicDir: string, dir = root, out: string[] = []): string[] {
  if (dir !== root && existsSync(join(dir, 'package.json')))
    return out
  for (const entry of readableEntries(dir)) {
    if (isNotSourceDir(entry.name))
      continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (resolve(path) !== publicDir)
        sourceFiles(root, publicDir, path, out)
    }
    // A link is skipped: its target may lie outside the app, or be a file the app reaches twice.
    else if (entry.isFile() && (SOURCE_FILE_RE.test(entry.name) || STYLE_OR_SCRIPT_RE.test(entry.name))) {
      out.push(relPosix(root, path))
    }
  }
  return out.sort()
}

// prunelle or an `@prunellejs/*` package behind this release, written as a version, a `^`/`~` range or a tarball URL: the same spelling at this version.
function bumpedPrunelle(name: string, version: string): string | undefined {
  if (name !== 'prunelle' && !name.startsWith('@prunellejs/'))
    return undefined
  const range = RANGE_VERSION_RE.exec(version)
  const tarball = range === null ? TARBALL_VERSION_RE.exec(version) : null
  const current = range?.[2] ?? tarball?.[1]
  if (current === undefined || Bun.semver.order(current, pkg.version) >= 0)
    return undefined
  return range !== null ? `${range[1]}${pkg.version}` : version.replaceAll(current, pkg.version)
}

// Every `@prunellejs/*` package is released at prunelle's version, so they all move with it.
function upgradePackageJson(text: string, rules: readonly [RegExp, string][], cliRules: readonly [RegExp, string][]): string {
  const json = JSON.parse(text) as Record<string, unknown>
  const indent = /^\{\n([ \t]+)"/.exec(text)?.[1] ?? '  '
  const before = JSON.stringify(json, null, indent)
  const range = `^${pkg.version}`
  for (const field of DEP_FIELDS) {
    const deps = json[field] as Record<string, string> | undefined
    if (deps === undefined)
      continue
    for (const [name, version] of Object.entries(deps))
      deps[name] = bumpedPrunelle(name, version) ?? version
    if (!Object.entries(deps).some(([name, version]) => kayTargetPackage(name, version) !== undefined))
      continue
    const next = new Map<string, string>()
    for (const [name, version] of Object.entries(deps)) {
      const target = kayTargetPackage(name, version)
      if (target !== undefined)
        next.set(target, range)
      else if (!next.has(name))
        next.set(name, version)
    }
    json[field] = Object.fromEntries([...next.entries()].sort(([a], [b]) => a.localeCompare(b)))
  }
  const scripts = json.scripts as Record<string, string> | undefined
  if (scripts !== undefined)
    json.scripts = Object.fromEntries(Object.entries(scripts).map(([name, cmd]) => [name, apply(apply(cmd, rules), cliRules)]))
  const after = JSON.stringify(json, null, indent)
  return after === before ? text : `${after}\n`
}

const exportCache = new Map<string, Set<string>>()

/** The names an entry of `prunelle` exports, read from its source. */
function exportsOf(file: string): Set<string> {
  let names = exportCache.get(file)
  if (names === undefined) {
    names = new Set()
    for (const stmt of parseTsx(file, readFileSync(file, 'utf8')).body) {
      if (stmt.type !== 'ExportNamedDeclaration')
        continue
      for (const spec of stmt.specifiers)
        names.add(spec.exported.type === 'Identifier' ? spec.exported.name : String(spec.exported.value))
      const decl = stmt.declaration
      if (decl?.type === 'VariableDeclaration') {
        for (const d of decl.declarations) {
          if (d.id.type === 'Identifier')
            names.add(d.id.name)
        }
      }
      else if (decl !== null && 'id' in decl && decl.id?.type === 'Identifier') {
        names.add(decl.id.name)
      }
    }
    exportCache.set(file, names)
  }
  return names
}

// A name kay exported that prunelle no longer does is reported on the line importing it.
function checkImports(file: string, code: string, manual: string[]): void {
  let body: ReturnType<typeof parseTsx>['body']
  try {
    body = parseTsx(file, code).body
  }
  catch (err) {
    manual.push(formatParseManual(file, err, 'fix the syntax error and check its prunelle imports'))
    return
  }
  for (const stmt of body) {
    if (stmt.type !== 'ImportDeclaration' || !PRUNELLE_SOURCE_RE.test(stmt.source.value))
      continue
    const line = code.slice(0, stmt.start).split('\n').length
    const entry = prunelleEntry(stmt.source.value)
    if (entry === undefined) {
      manual.push(`${file}:${line}: prunelle has no ${stmt.source.value} entry: import from prunelle, prunelle/server, prunelle/config or prunelle/test.`)
      continue
    }
    for (const spec of stmt.specifiers) {
      const name = spec.type === 'ImportSpecifier' ? (spec.imported.type === 'Identifier' ? spec.imported.name : String(spec.imported.value)) : undefined
      if (name !== undefined && !exportsOf(entry).has(name))
        manual.push(`${file}:${line}: ${stmt.source.value} does not export ${name}.`)
    }
  }
}
