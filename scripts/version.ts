#!/usr/bin/env bun
// Bumps every package under packages/*/package.json (plus peerDependencies.prunelle, bun.lock and docs/bun.lock) in lockstep, then commits and creates annotated tag v<next>.
// Usage: bun scripts/version.ts <patch|minor|major|X.Y.Z> [--dry-run]

import { readFileSync, writeFileSync } from 'node:fs'
import { Glob } from 'bun'
import { lastMinorTag, minorRefusal, patchRefusal } from './release-cadence'

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const level = args.find(a => !a.startsWith('-'))

if (!level) {
  console.error('Usage: bun scripts/version.ts <patch|minor|major|X.Y.Z> [--dry-run]')
  process.exit(1)
}

function nextVersion(current: string, target: string): string {
  if (/^\d+\.\d+\.\d+$/.test(target))
    return target

  const match = current.match(/^(\d+)\.(\d+)\.(\d+)$/)
  if (!match)
    throw new Error(`Unsupported current version: ${current}`)

  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])

  if (target === 'patch')
    return `${major}.${minor}.${patch + 1}`
  if (target === 'minor')
    return `${major}.${minor + 1}.0`
  if (target === 'major')
    return `${major + 1}.0.0`

  throw new Error(`Unknown release level: ${target}`)
}

const corePkgPath = 'packages/prunelle/package.json'
const corePkg = JSON.parse(readFileSync(corePkgPath, 'utf8')) as { version: string }
const next = nextVersion(corePkg.version, level)
const tag = `v${next}`

const early = process.env.PRUNELLE_EARLY_MINOR?.trim()
if (next.endsWith('.0')) {
  const tags = Bun.spawnSync(['git', 'tag', '--sort=-creatordate', '--format=%(refname:short) %(creatordate:iso-strict)']).stdout.toString().split('\n')
  const refusal = minorRefusal(lastMinorTag(tags), new Date())
  if (refusal !== undefined && !early) {
    console.error(refusal)
    process.exit(1)
  }
}
else {
  const lastTag = Bun.spawnSync(['git', 'describe', '--tags', '--abbrev=0']).stdout.toString().trim()
  const refusal = lastTag === '' ? undefined : patchRefusal(lastTag, Bun.spawnSync(['git', 'log', `${lastTag}..HEAD`, '--format=%B']).stdout.toString())
  if (refusal !== undefined) {
    console.error(refusal)
    process.exit(1)
  }
}

if (dryRun) {
  console.log(`${corePkg.version} -> ${next} (${tag})`)
  process.exit(0)
}

const manifests: string[] = []
for await (const p of new Glob('packages/*/package.json').scan('.'))
  manifests.push(p)
manifests.sort()

for (const p of manifests) {
  const pkg = JSON.parse(readFileSync(p, 'utf8')) as {
    version: string
    dependencies?: Record<string, string>
    peerDependencies?: Record<string, string>
  }
  pkg.version = next
  // @prunellejs/upgrade depends on the prunelle it moves apps to.
  if (pkg.dependencies && 'prunelle' in pkg.dependencies)
    pkg.dependencies['prunelle'] = `^${next}`
  if (pkg.peerDependencies) {
    if ('prunelle' in pkg.peerDependencies)
      pkg.peerDependencies['prunelle'] = `^${next}`
  }
  writeFileSync(p, `${JSON.stringify(pkg, null, 2)}\n`)
}


const run = (cmd: string[]) => {
  const proc = Bun.spawnSync(cmd, { stdout: 'inherit', stderr: 'inherit' })
  if (proc.exitCode !== 0)
    process.exit(proc.exitCode || 1)
}

run(['bun', 'install', '--silent'])
run(['bun', 'install', '--silent', '--cwd', 'docs'])
run(['git', 'add', ...manifests, 'bun.lock', 'docs/bun.lock'])
run(['git', 'commit', '-m', `chore(release): ${tag}`])
run(['git', 'tag', '-a', tag, '-m', early && next.endsWith('.0') ? `Prunelle ${tag}\n\nEarly minor: ${early}` : `Prunelle ${tag}`])

console.log(tag)
