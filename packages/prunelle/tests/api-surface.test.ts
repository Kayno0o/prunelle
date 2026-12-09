import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { announced, breakingChanges, canonicalUnions, measureSurface, surfaceChanges } from '../../../scripts/api-surface'
import { BREAKING_TRAILER, patchRefusal } from '../../../scripts/release-cadence'

describe('#498 the public API ratchet', () => {
  const root = mkdtempSync(join(tmpdir(), 'prunelle-api-'))
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  test('records each export of an entry point with its type, the unexported types an export names, and skips ./internal entries; a lazy wrapper gets the type it returns, not its module alias', () => {
    mkdirSync(join(root, 'packages/kit/src'), { recursive: true })
    writeFileSync(join(root, 'tsconfig.json'), '{ "compilerOptions": { "strict": true, "module": "ESNext", "moduleResolution": "bundler", "target": "ESNext" } }\n')
    writeFileSync(join(root, 'packages/kit/package.json'), JSON.stringify({ name: 'kit', exports: { '.': './src/index.ts', './internal/x': './src/x.ts' } }))
    writeFileSync(join(root, 'packages/kit/src/options.ts'), 'export interface Options { size?: number, label: string }\nexport interface Draft { label: string }\nexport interface Extra { n: number }\n')
    writeFileSync(join(root, 'packages/kit/src/x.ts'), 'export const hidden = 1\n')
    writeFileSync(join(root, 'packages/kit/src/helper.ts'), 'export async function run(n: number): Promise<number> { return n }\n')
    writeFileSync(join(root, 'packages/kit/src/index.ts'), [
      'import type { Draft, Options } from \'./options\'',
      'export function make<T extends string>(name: T, mode: Mode, options?: Options): { name: T } { const draft: Draft = { label: name }; return { name: draft.label as T } }',
      'export type Mode = \'a\' | \'b\'',
      'export interface Box<T extends string = \'a\'> { value: T }',
      'export const VERSION = 2',
      'export function extra(): import(\'./options\').Extra { return { n: 1 } }',
      'type HelperMod = typeof import(\'./helper\')',
      'export function run(...args: Parameters<HelperMod[\'run\']>): ReturnType<HelperMod[\'run\']> { return (require(\'./helper\') as HelperMod).run(...args) }',
    ].join('\n'))
    expect(measureSurface(root)).toEqual({
      'kit': {
        Box: 'interface<T extends string = "a"> { value: T }',
        Mode: 'type = "a" | "b"',
        VERSION: 'value: 2',
        extra: 'value: () => Extra',
        make: 'value: <T extends string>(name: T, mode: Mode, options?: Options) => { name: T; }',
        run: 'value: (n: number) => Promise<number>',
      },
      'kit/~': {
        Extra: 'interface { n: number }',
        Options: 'interface { size?: number | undefined; label: string }',
      },
    })
  })

  test('a union is recorded with its members sorted at every level, whatever order TypeScript met them in, and a string literal holding " | " stays whole', () => {
    mkdirSync(join(root, 'packages/order/src'), { recursive: true })
    writeFileSync(join(root, 'packages/order/package.json'), JSON.stringify({ name: 'order', exports: { '.': './src/index.ts' } }))
    writeFileSync(join(root, 'packages/order/src/index.ts'), [
      'export type Late = \'z\' | \'a\'',
      'export type Kind = \'b\' | \'a | c\' | \'a\'',
      'export interface Config { mode?: \'y\' | \'x\' | undefined; nested: { list: Array<\'q\' | \'p\'>; fn: (a: number | string, b?: \'t\' | \'s\') => \'n\' | \'m\' } }',
      'export function pick(kind: Kind | Late | null): Kind | Late { return kind ?? \'a\' }',
    ].join('\n'))
    const { order } = measureSurface(root)
    expect(order!.Late).toBe('type = "a" | "z"')
    expect(order!.Kind).toBe('type = "a | c" | "a" | "b"')
    expect(order!.Config).toBe('interface { mode?: "x" | "y" | undefined; nested: { list: Array<"p" | "q">; fn: (a: number | string, b?: "s" | "t") => "m" | "n"; } }')
    expect(order!.pick).toBe('value: (kind: Kind | Late | null) => Kind | Late')
  })

  test('canonicalUnions sorts conditional, generic and indexed shapes and leaves a type without a union as it was', () => {
    expect(canonicalUnions('type<T extends B | A = D | C> = T extends 2 | 1 ? Y | X : never')).toBe('type<T extends A | B = C | D> = T extends 1 | 2 ? X | Y : never')
    expect(canonicalUnions('interface { [key: string]: Map<b | a, (x: 1) => d | c> | null }')).toBe('interface { [key: string]: Map<a | b, (x: 1) => c | d> | null }')
    expect(canonicalUnions('value: (a: "x | y") => void\nvalue: () => `${"b" | "a"}`')).toBe('value: (a: "x | y") => void\nvalue: () => `${"b" | "a"}`')
    expect(canonicalUnions('value: () => void')).toBe('value: () => void')
  })

  const before = {
    'prunelle': { signal: 'value: () => void', computed: 'value: () => void' },
    'prunelle/~': { Options: 'interface { a: string }' },
    '@prunellejs/auth': { createAuth: 'value: () => void' },
  }

  test('an export gone or retyped in a stable package breaks; one added, or any change to an experimental package, does not', () => {
    const after = {
      'prunelle': { signal: 'value: (x: number) => void', effect: 'value: () => void' },
      'prunelle/~': { Options: 'interface { a: number }' },
      '@prunellejs/auth': { createAuth: 'value: (x: number) => void' },
    }
    const changes = surfaceChanges(before, after)
    expect(changes).toEqual([
      { entry: 'prunelle', name: 'signal', kind: 'changed', held: true },
      { entry: 'prunelle', name: 'computed', kind: 'removed', held: true },
      { entry: 'prunelle', name: 'effect', kind: 'added', held: true },
      { entry: 'prunelle/~', name: 'Options', kind: 'changed', held: true },
      { entry: '@prunellejs/auth', name: 'createAuth', kind: 'changed', held: false },
    ])
    expect(breakingChanges(changes).map(c => `${c.entry} ${c.name}`)).toEqual(['prunelle signal', 'prunelle computed', 'prunelle/~ Options'])
  })

  test('an interface gaining only optional members extends the API; a required member, or a member changed inside a nested type, breaks it', () => {
    const config = 'interface { on?: (x: number) => void; site: { host: string; port: number } }'
    const kinds = (now: string): string[] => surfaceChanges({ prunelle: { Config: config } }, { prunelle: { Config: now } }).map(change => change.kind)
    expect(kinds('interface { on?: (x: number) => void; site: { host: string; port: number }; lang?: string | undefined }')).toEqual(['extended'])
    expect(kinds('interface { readonly lang?: Map<string, () => void>; on?: (x: number) => void; site: { host: string; port: number } }')).toEqual(['extended'])
    expect(kinds('interface { on?: (x: number) => void; site: { host: string; port: number }; lang: string }')).toEqual(['changed'])
    expect(kinds('interface { on?: (x: number) => void; site: { host: string; port: string } }')).toEqual(['changed'])
    expect(kinds('interface { site: { host: string; port: number } }')).toEqual(['changed'])
    expect(kinds('interface<T> { on?: (x: number) => void; site: { host: string; port: number } }')).toEqual(['changed'])
    expect(kinds('interface { on?: (x: number) => void; site: { host: string; port: number; tls?: boolean } }')).toEqual(['changed'])
    expect(kinds('interface { on?: (x: number) => void; site: { host: string; tls?: boolean; port: number } }')).toEqual(['changed'])
    expect(breakingChanges([{ entry: 'prunelle', name: 'Config', kind: 'extended', held: true }])).toEqual([])
  })

  test('a function gaining only optional parameters at the end extends the API; any other change to its signature breaks it', () => {
    const kinds = (was: string, now: string): string[] => surfaceChanges({ prunelle: { f: was } }, { prunelle: { f: now } }).map(change => change.kind)
    const f = 'value: <T extends () => void>(a: T, b: (x: number, y: string) => void) => Promise<T>'
    expect(kinds(f, 'value: <T extends () => void>(a: T, b: (x: number, y: string) => void, c?: number, ...rest: Array<string>) => Promise<T>')).toEqual(['extended'])
    expect(kinds('value: () => void', 'value: (c?: number) => void')).toEqual(['extended'])
    expect(kinds(f, 'value: <T extends () => void>(a: T, b: (x: number, y: string) => void, c: number) => Promise<T>')).toEqual(['changed'])
    expect(kinds(f, 'value: <T extends () => void>(c?: number, a: T, b: (x: number, y: string) => void) => Promise<T>')).toEqual(['changed'])
    expect(kinds(f, 'value: <T extends () => void>(a: string, b: (x: number, y: string) => void, c?: number) => Promise<T>')).toEqual(['changed'])
    expect(kinds(f, 'value: <T extends () => void>(a: T, b: (x: number, y: string) => void, c?: number) => Promise<void>')).toEqual(['changed'])
    expect(kinds(f, 'value: <T>(a: T, b: (x: number, y: string) => void, c?: number) => Promise<T>')).toEqual(['changed'])
    expect(kinds('value: () => void', 'value: { (): void; (c?: number): void; }')).toEqual(['changed'])
  })

  test('a whole entry point gone counts each of its exports as removed', () => {
    expect(surfaceChanges(before, { ...before, '@prunellejs/auth': {}, 'prunelle': { signal: before.prunelle.signal } })).toEqual([
      { entry: 'prunelle', name: 'computed', kind: 'removed', held: true },
      { entry: '@prunellejs/auth', name: 'createAuth', kind: 'removed', held: false },
    ])
  })

  test('a BREAKING CHANGE line announces a break, and refuses a patch over it', () => {
    expect(BREAKING_TRAILER.test('fix(x): y\n\nBREAKING CHANGE: signal takes a number')).toBe(true)
    expect(BREAKING_TRAILER.test('fix(x): y\n\nBREAKING-CHANGE: signal takes a number')).toBe(true)
    expect(BREAKING_TRAILER.test('fix(x): y\n\nBREAKING CHANGE:')).toBe(false)
    expect(BREAKING_TRAILER.test('fix(x): mention BREAKING CHANGE: inline')).toBe(false)
    expect(patchRefusal('v0.11.0', 'fix(x): y\n\nBREAKING CHANGE: signal takes a number\n')).toBe('a commit since v0.11.0 carries a BREAKING CHANGE line, and a breaking change ships only in a minor: cut `just minor` instead.')
    expect(patchRefusal('v0.11.0', 'fix(x): y\n')).toBeUndefined()
  })

  test('a changed stable export is accounted for by a BREAKING CHANGE line, or by an API-change line that leaves a patch possible', () => {
    expect(announced('feat(x): y\n\nBREAKING CHANGE: signal takes a number')).toBe(true)
    expect(announced('feat(x): y\n\nAPI-change: TestApp gains ws, which apps only call')).toBe(true)
    expect(patchRefusal('v0.11.0', 'feat(x): y\n\nAPI-change: TestApp gains ws, which apps only call')).toBeUndefined()
    expect(announced('feat(x): y\n\nAPI-change:')).toBe(false)
    expect(announced('feat(x): the API-change: line')).toBe(false)
  })
})
