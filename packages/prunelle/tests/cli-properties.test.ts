// Property tests for prunelle CLI utilities: each property states an invariant a past fix restored (#460).
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import fc from 'fast-check'
import { parseSync } from 'oxc-parser'
import { formatFrenchDate } from '../src/a11y/declaration'
import { unresolvedImport } from '../src/cli/check-imports'
import { externalRedirectWarnings, securityConfigWarnings } from '../src/cli/check-security'
import { takeRoot } from '../src/cli/commands'
import { hasOpaqueChild } from '../src/cli/form-opaque-children'
import { formatTypecheckError, typeErrors } from '../src/cli/typecheck'
import { notAnApp, upgradeProject } from '../../upgrade/src/upgrade'
import { prunelleName, renameKayNames } from '../../upgrade/src/names'

const identArb = fc.stringMatching(/^[a-z][a-zA-Z0-9]{2,9}$/)
  .filter(s => !/kay/i.test(s) && s !== 'children' && s !== 'undefined' && s !== 'Response' && s !== 'globalThis' && s !== 'external')

describe('prunelleName and renameKayNames rewrite kay/aliases safely and idempotently (b70c349)', () => {
  test('prunelleName preserves case, returns undefined when unchanged, and is idempotent', () => {
    const casing = fc.constantFrom(
      ['kay', 'prunelle'],
      ['Kay', 'Prunelle'],
      ['KAY', 'PRUNELLE'],
    ) as fc.Arbitrary<[string, string]>

    fc.assert(fc.property(identArb, casing, identArb, (pre, [from, to], post) => {
      const input = `${pre}${from}${post}`
      const renamed = prunelleName(input)
      expect(renamed).toBe(`${pre}${to}${post}`)
      // Running prunelleName again on a renamed identifier returns undefined (idempotent).
      expect(prunelleName(renamed!)).toBeUndefined()
      // Identifiers without any `kay` casing (and not in RENAMED_EXPORTS) return undefined.
      expect(prunelleName(`${pre}${post}`)).toBeUndefined()
    }), { numRuns: 100 })
  })

  test('renameKayNames leaves unrelated TS untouched, rewrites alias exact/subpath specifiers, pins shadowed/re-exported/shorthand bindings, and is idempotent', () => {
    const aliasName = fc.stringMatching(/^@[a-z]{2,6}\/[a-z]{2,6}$/)
    const subpath = fc.stringMatching(/^[a-z]{2,6}$/)

    fc.assert(fc.property(aliasName, subpath, identArb, (alias, sub, localId) => {
      const aliases = new Map([[alias, 'prunelle']])

      // 1. Code without kay or alias is byte-for-byte unchanged.
      const plain = `import { ${localId} } from 'other-pkg'\nexport const x = ${localId}\n`
      expect(renameKayNames('a.ts', plain, aliases)).toBe(plain)

      // 2. Alias exact & subpath imports + triple-slash reference rewrite to target.
      const aliased = [
        `/// <reference types="${alias}/client" />`,
        `import { signal } from '${alias}'`,
        `import { a } from '${alias}/${sub}'`,
        `export const v = signal(a)`,
      ].join('\n')
      const out = renameKayNames('a.ts', aliased, aliases)
      expect(out).toContain('/// <reference types="prunelle/client" />')
      expect(out).toContain('from \'prunelle\'')
      expect(out).toContain(`from 'prunelle/${sub}'`)
      // Idempotent once rewritten.
      expect(renameKayNames('a.ts', out, aliases)).toBe(out)

      // 3. Shadowed binding (renamed symbol already declared locally) pins the local name via `as`.
      const shadowed = [
        `import { defineKayConfig } from '@kayjs/kay'`,
        `const definePrunelleConfig = 1`,
        `export const cfg = defineKayConfig({ ${localId}: definePrunelleConfig })`,
      ].join('\n')
      const shadowedOut = renameKayNames('a.ts', shadowed)
      expect(shadowedOut).toContain('definePrunelleConfig as defineKayConfig')
      expect(shadowedOut).toContain('defineKayConfig({')

      // 4. Shorthand object property pins local name so the property key doesn't silently change.
      const shorthand = [
        `import { kayHelper } from '@kayjs/kay'`,
        `export const obj = { kayHelper }`,
      ].join('\n')
      const shorthandOut = renameKayNames('a.ts', shorthand)
      expect(shorthandOut).toContain('prunelleHelper as kayHelper')
      expect(shorthandOut).toContain('{ kayHelper }')
    }), { numRuns: 80 })
  })
})

describe('upgradeProject is idempotent, preserves non-CLI kay mentions, skips publicDir, and survives syntax errors (5b40610, 8a02a4c, 9b097c5, b70c349, ad9b5d6, 27058eb, f1f714d, 5adc11a)', () => {
  const scratchRoot = mkdtempSync(join(tmpdir(), 'pru-cli-upgrade-prop-'))

  afterAll(() => {
    rmSync(scratchRoot, { recursive: true, force: true })
  })

  test('notAnApp rejects non-kay/non-prunelle directories and accepts any directory naming @kayjs/*, prunelle, or a config file', () => {
    const depName = fc.stringMatching(/^[a-z]{3,10}$/).filter(s => s !== 'prunelle')
    const validDep = fc.constantFrom('@kayjs/kay', '@kayjs/content', 'prunelle', '@prunellejs/icons')

    let seq = 0
    fc.assert(fc.property(depName, validDep, (otherDep, kayDep) => {
      const dir = join(scratchRoot, `notapp-${seq++}`)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', dependencies: { [otherDep]: '^1.0.0' } }))
      expect(notAnApp(dir)).toBeDefined()

      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', dependencies: { [kayDep]: '^2.0.0' } }))
      expect(notAnApp(dir)).toBeUndefined()
    }), { numRuns: 20 })
  })

  test('upgradeProject rewrites CLI invocations and .d.ts, preserves non-CLI kay mentions and publicDir, survives broken TS, and is idempotent', () => {
    const cliCmd = fc.constantFrom('bunx kay build', 'npx kay dev', 'bun run kay check', 'kay build')
    const nonCli = fc.constantFrom('USER kay', 'runs-on: kay', 'echo kay', 'maintainer: kay')
    const pubName = fc.constantFrom('static-assets', 'public-files')

    let seq = 0
    fc.assert(fc.property(cliCmd, nonCli, pubName, (cmd, keepLine, pubDir) => {
      const dir = join(scratchRoot, `proj-${seq++}`)
      mkdirSync(join(dir, 'src'), { recursive: true })
      mkdirSync(join(dir, pubDir), { recursive: true })

      writeFileSync(join(dir, 'package.json'), JSON.stringify({
        name: 'demo',
        scripts: { build: cmd, greet: keepLine },
        dependencies: { '@kayjs/kay': '^2.0.0' },
      }, null, 2))
      writeFileSync(join(dir, 'kay.config.ts'), `import { defineKayConfig } from '@kayjs/kay'\nexport default defineKayConfig({ publicDir: '${pubDir}' })\n`)
      writeFileSync(join(dir, 'AGENTS.md'), `Run \`${cmd}\` for Kay v2.\n${keepLine}\n`)
      writeFileSync(join(dir, 'Dockerfile'), `FROM alpine\n${keepLine}\nRUN ${cmd}\n`)
      writeFileSync(join(dir, 'src', 'env.d.ts'), `/// <reference types="@kayjs/kay/client" />\n`)
      writeFileSync(join(dir, 'src', 'broken.ts'), `import { a } from '@kayjs/kay'\nexport const x = (\n`)
      writeFileSync(join(dir, pubDir, 'keep.ts'), `import { x } from '@kayjs/kay'\nexport const y = x\n`)

      const first = upgradeProject(dir)
      expect(first.changed.length).toBeGreaterThan(0)
      // Syntax error in broken.ts never aborts the run and is reported in manual.
      expect(first.manual.some(m => m.includes('broken.ts'))).toBe(true)

      const pkgAfter = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
      expect(pkgAfter.scripts.build).toContain('prunelle')
      expect(pkgAfter.scripts.greet).toBe(keepLine)

      const dockerAfter = readFileSync(join(dir, 'Dockerfile'), 'utf8')
      expect(dockerAfter).toContain(keepLine)
      expect(dockerAfter).toContain('prunelle')

      const agentsAfter = readFileSync(join(dir, 'AGENTS.md'), 'utf8')
      expect(agentsAfter).toContain(keepLine)
      expect(agentsAfter).not.toMatch(/\bkay v2\b/i)

      expect(readFileSync(join(dir, 'src', 'env.d.ts'), 'utf8')).toContain('prunelle/client')
      // Files inside configured publicDir are untouched.
      expect(readFileSync(join(dir, pubDir, 'keep.ts'), 'utf8')).toContain('@kayjs/kay')

      // Running a second time is strictly idempotent (no files rewritten).
      const second = upgradeProject(dir)
      expect(second.changed).toEqual([])
    }), { numRuns: 16 })
  })
})

describe('externalRedirectWarnings and securityConfigWarnings catch unsafe redirects and inline CSP directives (ddf9f2f)', () => {
  test('externalRedirectWarnings skips Response.redirect and relative paths, warns on external URLs unless external: true or spread', () => {
    const extPrefix = fc.constantFrom('https://', 'http://', '//')
    const host = fc.stringMatching(/^[a-z]{2,8}\.[a-z]{2,4}$/)
    const path = fc.stringMatching(/^\/[a-z0-9_-][a-z0-9/_-]{0,10}$/)
    const useTemplate = fc.boolean()

    fc.assert(fc.property(extPrefix, host, path, identArb, useTemplate, (proto, h, p, obj, tpl) => {
      const urlArg = tpl ? `\`${proto}${h}${p}/\${id}\`` : `'${proto}${h}${p}'`
      const check = (code: string) => externalRedirectWarnings(['a.ts'], () => code, (f, o) => `${f}:${o}`)

      // Missing 3rd arg or explicit external: false / undefined warns.
      expect(check(`${obj}.redirect(${urlArg})`).length).toBe(1)
      expect(check(`${obj}.redirect(${urlArg}, 302, { external: false })`).length).toBe(1)
      expect(check(`${obj}.redirect(${urlArg}, 302, { external: true, external: undefined })`).length).toBe(1)

      // Explicit external: true, spread, Response.redirect, globalThis.Response.redirect, or relative path do not warn.
      expect(check(`${obj}.redirect(${urlArg}, 302, { external: true })`)).toEqual([])
      expect(check(`${obj}.redirect(${urlArg}, 302, { ...opts })`)).toEqual([])
      expect(check(`Response.redirect(${urlArg})`)).toEqual([])
      expect(check(`globalThis.Response.redirect(${urlArg})`)).toEqual([])
      expect(check(`${obj}.redirect('${p}')`)).toEqual([])
    }), { numRuns: 100 })
  })

  test('securityConfigWarnings flags unsafe-inline in code directives regardless of case and ignores style-src-attr or non-code directives', () => {
    const codeDir = fc.constantFrom('default-src', 'script-src', 'script-src-elem', 'style-src', 'style-src-elem')
    const safeDir = fc.constantFrom('style-src-attr', 'img-src', 'font-src', 'connect-src', 'media-src')
    const unsafeToken = fc.constantFrom('\'unsafe-inline\'', '\'UNSAFE-INLINE\'', '\'Unsafe-Inline\'')

    fc.assert(fc.property(codeDir, safeDir, unsafeToken, (badD, okD, tok) => {
      const warns = securityConfigWarnings({ csp: `${badD} 'self' ${tok}; ${okD} ${tok}` })
      expect(warns.length).toBe(1)
      expect(warns[0]!).toContain(badD)
      expect(warns[0]!).not.toContain(okD)

      // Only non-code / style-src-attr directive produces zero warnings.
      expect(securityConfigWarnings({ csp: `${okD} 'self' ${tok}` })).toEqual([])
    }), { numRuns: 80 })
  })
})

describe('hasOpaqueChild detects opaque JSX children and ignores plain expressions (808f5c9)', () => {
  function firstFormChildren(code: string) {
    const parsed = parseSync('a.tsx', code, { lang: 'tsx' })
    const stack: unknown[] = [parsed.program]
    while (stack.length > 0) {
      const node = stack.pop() as Record<string, unknown> | null
      if (!node || typeof node !== 'object')
        continue
      if (node.type === 'JSXElement') {
        const opening = node.openingElement as { name?: { type?: string, name?: string } }
        if (opening?.name?.type === 'JSXIdentifier' && opening.name.name === 'form')
          return { children: node.children as readonly never[], program: parsed.program }
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value))
          stack.push(...value)
        else if (value && typeof value === 'object')
          stack.push(value)
      }
    }
    throw new Error('form element not found')
  }

  test('returns true for children, obj.children, JSX-bound vars, and JSX-returning calls; false for plain expressions', () => {
    const wrapExpr = fc.constantFrom<(e: string) => string>(
      e => e,
      e => `(${e} as unknown)`,
      e => `${e}!`,
      e => `(${e} satisfies unknown)`,
    )

    fc.assert(fc.property(identArb, identArb, wrapExpr, (varName, fnName, wrap) => {
      fc.pre(varName !== fnName)

      // Opaque cases: `{children}`, `{obj.children}`, `{jsxVar}`, `{jsxFn()}` (even through TS wrappers).
      for (const expr of [
        wrap('children'),
        wrap(`${varName}.children`),
        wrap(varName),
        wrap(`${fnName}()`),
      ]) {
        const code = `const ${varName} = <input name="a" />\nfunction ${fnName}() { return <input name="b" /> }\nexport const C = () => <form>{${expr}}</form>`
        const { children, program } = firstFormChildren(code)
        expect(hasOpaqueChild(children, program)).toBe(true)
      }

      // Non-opaque cases: plain non-JSX variable, non-JSX function call, non-children property, computed [children]/['children'], string literal.
      for (const expr of [
        varName,
        `${fnName}()`,
        `${varName}.label`,
        `${varName}[children]`,
        `${varName}['children']`,
        `'text'`,
      ]) {
        const code = `const ${varName} = 'hello'\nfunction ${fnName}() { return 'text' }\nexport const C = () => <form>{${expr}}</form>`
        const { children, program } = firstFormChildren(code)
        expect(hasOpaqueChild(children, program)).toBe(false)
      }
    }), { numRuns: 60 })
  })
})

describe('unresolvedImport skips prunelle/kayjs/virtual/refused-foreign specifiers and names missing packages (19ab672)', () => {
  const pkgSeg = fc.stringMatching(/^[a-z][a-z0-9-]{2,10}$/)

  test('returns undefined for skipped prefixes and refused foreign imports, and names root package or missing file otherwise', () => {
    const skipped = fc.oneof(
      fc.constant('prunelle'),
      pkgSeg.map(s => `prunelle/${s}`),
      pkgSeg.map(s => `@kayjs/${s}`),
      pkgSeg.map(s => `~icons/lucide/${s}`),
      pkgSeg.map(s => `virtual:${s}`),
    )

    fc.assert(fc.property(skipped, (spec) => {
      expect(unresolvedImport('/tmp/app/src/a.ts', 'src/a.ts', spec)).toBeUndefined()
    }), { numRuns: 60 })

    // Refused foreign imports (react, solid-js, next) are reported by compiler mistakes, not unresolvedImport.
    const foreign = fc.constantFrom(
      ['react', 'useState'],
      ['solid-js', 'createSignal'],
      ['vue', 'ref'],
    ) as fc.Arbitrary<[string, string]>
    fc.assert(fc.property(foreign, ([source, imported]) => {
      expect(unresolvedImport('/tmp/app/src/a.ts', 'src/a.ts', source, [{ imported }])).toBeUndefined()
    }), { numRuns: 20 })

    // Missing relative file vs missing unscoped / scoped package with subpath.
    fc.assert(fc.property(pkgSeg, pkgSeg, pkgSeg, (scope, name, sub) => {
      const relErr = unresolvedImport('/tmp/nonexistent-pru-dir/a.ts', 'src/a.ts', `./missing-${name}`)
      expect(relErr).toContain('does not resolve to a file')

      const bareErr = unresolvedImport('/tmp/nonexistent-pru-dir/a.ts', 'src/a.ts', `missing-pkg-${name}/${sub}`)
      expect(bareErr).toContain(`run bun add missing-pkg-${name},`)

      const scopedErr = unresolvedImport('/tmp/nonexistent-pru-dir/a.ts', 'src/a.ts', `@${scope}/missing-${name}/${sub}`)
      expect(scopedErr).toContain(`run bun add @${scope}/missing-${name},`)
    }), { numRuns: 60 })
  })
})

describe('typeErrors and formatTypecheckError round-trip tsc and bun check diagnostics (e954c2d)', () => {
  const fileArb = fc.stringMatching(/^src\/[a-z]{2,8}\.tsx$/)
  const posArb = fc.integer({ min: 1, max: 500 })
  const codeArb = fc.integer({ min: 1000, max: 9999 }).map(n => `TS${n}`)
  const msgArb = fc.stringMatching(/^[A-Za-z0-9 _.:'-]{3,32}$/)

  test('parses tsc and bun check XML errors into exact fields, formats file:line:col, and falls back on unmatched output', () => {
    fc.assert(fc.property(fileArb, posArb, posArb, codeArb, msgArb, (file, line, col, code, msg) => {
      const tscOut = `${file}(${line},${col}): error ${code}: ${msg}`
      const tscParsed = typeErrors(tscOut)
      expect(tscParsed).toEqual([{ file, line, col, message: `${code}: ${msg}` }])
      expect(formatTypecheckError(tscParsed[0]!)).toBe(`${file}:${line}:${col}: error: ${code}: ${msg}`)

      const xmlOut = `<error file="${file}" line="${line}" column="${col}" code="${code}">\n${msg}\n</error>`
      const xmlParsed = typeErrors(xmlOut)
      expect(xmlParsed).toEqual([{ file, line, col, message: `${code}: ${msg}` }])
      expect(formatTypecheckError(xmlParsed[0]!)).toBe(`${file}:${line}:${col}: error: ${code}: ${msg}`)

      // Plain text matching neither format returns a single fallback error.
      const fallback = typeErrors(msg)
      expect(fallback).toEqual([{ message: msg }])
      expect(formatTypecheckError(fallback[0]!)).toBe(`error: ${msg}`)
    }), { numRuns: 100 })
  })
})

describe('takeRoot and formatFrenchDate handle CLI root flags and Paris-time dates (12d7489, 8ac6f58)', () => {
  test('takeRoot treats --root <dir> and --root=<dir> identically, preserves arg order, is idempotent on rest, and rejects missing/flag values', () => {
    const dirSeg = fc.stringMatching(/^[a-z0-9][a-z0-9_-]{0,8}$/)
    const otherArg = fc.stringMatching(/^[a-z0-9_=-]{1,10}$/).filter(s => s !== '--root' && !s.startsWith('--root='))

    fc.assert(fc.property(
      fc.array(otherArg, { maxLength: 4 }),
      dirSeg,
      fc.array(otherArg, { maxLength: 4 }),
      (before, dir, after) => {
        const cwd = '/tmp/work'
        const splitForm = takeRoot([...before, '--root', dir, ...after], cwd)
        const eqForm = takeRoot([...before, `--root=${dir}`, ...after], cwd)
        expect(splitForm).toEqual(eqForm)
        expect(splitForm.root).toBe(resolve(cwd, dir))
        expect(splitForm.rest).toEqual([...before, ...after])
        // Running takeRoot again on `rest` leaves `rest` untouched and resolves cwd.
        expect(takeRoot(splitForm.rest, cwd)).toEqual({ root: resolve(cwd), rest: splitForm.rest })
      },
    ), { numRuns: 100 })

    // Missing value or flag-looking value after `--root` throws Exit with code 2.
    const badNext = fc.constantFrom(undefined, '--help', '-v', '--port')
    fc.assert(fc.property(badNext, (next) => {
      const args = next === undefined ? ['--root'] : ['--root', next]
      let caught: unknown
      try {
        takeRoot(args, '/tmp/work')
      }
      catch (err) {
        caught = err
      }
      expect(caught).toBeDefined()
      expect((caught as { code?: number }).code).toBe(2)
    }), { numRuns: 20 })
  })

  test('formatFrenchDate always formats Europe/Paris wall date matching YYYY-MM-DD and French human date across UTC midnight rollovers', () => {
    // Timestamps across 2020..2030 including 22:00-23:59Z where Paris (UTC+1/+2) is already the next calendar day.
    const tsArb = fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2030, 11, 31) })

    fc.assert(fc.property(tsArb, (ms) => {
      const date = new Date(ms)
      const { iso, human } = formatFrenchDate(date)
      expect(iso).toMatch(/^\d{4}-\d{2}-\d{2}$/)

      const expectedIso = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(date)
      expect(iso).toBe(expectedIso)

      const [year, , day] = iso.split('-') as [string, string, string]
      expect(human).toContain(year)
      // French day is either `1er` or the unpadded numeric day.
      const dayNum = Number(day)
      expect(human.includes(String(dayNum))).toBe(true)
    }), { numRuns: 120 })
  })
})
