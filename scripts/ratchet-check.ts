// Fails when a ratchet (scripts/size-ratchet.json, scripts/guardrails-ratchet.json) has an entry higher than, or missing from, the same file at a base commit: `--update` may only lower one.
// A change to the script that measures a ratchet may re-record it, as the rule itself moved.
//   bun scripts/ratchet-check.ts [--base <ref>]   (default: the merge-base of HEAD and origin/main)

import { fail, parse, runMain } from '@kaynooo/cli-kit'

const RATCHETS: Record<string, string[]> = {
  'scripts/size-ratchet.json': ['scripts/size-check.ts'],
  'scripts/guardrails-ratchet.json': ['scripts/guardrails-check.ts', 'scripts/guardrails-empty-handlers.ts'],
}

type Ratchet = Record<string, Record<string, number>>

export interface RaisedEntry {
  category: string
  key: string
  was: number | undefined
  now: number
}

/** The entries of `current` that are higher than in `base`, or absent from it. */
export function raisedEntries(base: Ratchet, current: Ratchet): RaisedEntry[] {
  const raised: RaisedEntry[] = []
  for (const [category, entries] of Object.entries(current)) {
    for (const [key, now] of Object.entries(entries)) {
      const was = base[category]?.[key]
      if (was === undefined || now > was)
        raised.push({ category, key, was, now })
    }
  }
  return raised
}

function git(args: string[]): string | undefined {
  const proc = Bun.spawnSync(['git', ...args], { stdout: 'pipe', stderr: 'pipe' })
  return proc.exitCode === 0 ? proc.stdout.toString().trim() : undefined
}

const USAGE = 'bun scripts/ratchet-check.ts [--base <ref>]: fails when a ratchet entry is higher than at the base commit, or new'

if (import.meta.main) {
  process.exitCode = await runMain({
    name: 'ratchet-check',
    usage: false,
    run: async (args) => {
      const { values } = parse(args, USAGE, {
        base: { type: 'string', description: 'the commit to compare with (defaults to the merge-base of HEAD and origin/main)' },
      }, { exits: [[0, 'no ratchet entry went up'], [1, 'an entry is higher than at the base, or new'], [2, 'a usage error']] })
      const base = values.base ?? git(['merge-base', 'HEAD', 'origin/main'])
      if (base === undefined || /^0+$/.test(base)) {
        console.log('ratchet-check: no base commit (no origin/main), skipped')
        return 0
      }
      const changed = new Set(git(['diff', '--name-only', base])?.split('\n'))
      const raised: string[] = []
      for (const [file, measuredBy] of Object.entries(RATCHETS)) {
        if (measuredBy.some(script => changed.has(script))) {
          console.log(`ratchet-check: ${file} is re-recorded, as ${measuredBy.filter(script => changed.has(script)).join(', ')} changed since ${base.slice(0, 10)}`)
          continue
        }
        const before = git(['show', `${base}:${file}`])
        const current: Ratchet = await Bun.file(file).json()
        for (const { category, key, was, now } of raisedEntries(before === undefined ? {} : JSON.parse(before), current))
          raised.push(`  ✗ ${file} ${category} ${key}: ${was === undefined ? `new entry at ${now}` : `${was} -> ${now}`}`)
      }
      if (raised.length > 0) {
        console.error(raised.join('\n'))
        return fail(`${raised.length} ratchet entr${raised.length === 1 ? 'y is' : 'ies are'} higher than at ${base.slice(0, 10)}`, 1, 'a ratchet only goes down: split the function or file, or handle the error, instead of raising its number with --update')
      }
      console.log(`✓ ratchets no higher than at ${base.slice(0, 10)}`)
      return 0
    },
  })
}
