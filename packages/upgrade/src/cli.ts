#!/usr/bin/env bun
// `bunx @prunellejs/upgrade [dir] [--no-install]`: moves an app written for kay v2 or an older prunelle onto this prunelle. Parsing, help, typo hints, completion and exit codes come from @kaynooo/cli-kit.

import { resolve } from 'node:path'
import { fail, parse, runMain } from '@kaynooo/cli-kit'
import { isOnKay, notAnApp, upgradeProject } from './upgrade'

/** Runs the command with `args`, resolving the folder against `cwd`; returns the exit code. */
export function runUpgrade(args: string[], cwd = process.cwd()): Promise<number> {
  return runMain({ name: 'upgrade', usage: false, run: args => upgrade(args, cwd) }, args)
}

async function upgrade(args: string[], cwd: string): Promise<number> {
  const { values, positionals: [dir] } = parse(args, 'upgrade [options] [dir]: moves an app written for kay v2 (@kayjs/kay) or an older prunelle onto this prunelle release', {
    'no-install': { type: 'boolean', description: 'do not run bun install after rewriting package.json' },
    'root': { type: 'string', description: 'the app folder, when it is not the current one or the [dir] argument' },
  }, { positionals: ['[dir]'], exits: [[0, 'every file was rewritten and nothing is left to do by hand'], [1, 'bun install failed, or steps are left to do by hand (printed)'], [2, 'a usage error']] })
  const root = resolve(cwd, values.root ?? dir ?? '.')
  const refused = notAnApp(root)
  if (refused !== undefined)
    return fail(refused, 1, 'run it in the app\'s folder, or pass that folder as [dir]')
  const fromKay = isOnKay(root)
  const res = upgradeProject(root)
  for (const file of res.changed)
    console.log(`  ${file}`)
  console.log(`prunelle upgrade rewrote ${res.changed.length} file${res.changed.length === 1 ? '' : 's'}`)
  const moved = res.changed.some(file => file === 'package.json' || file.endsWith('/package.json'))
  let installFailed = false
  if (moved && values['no-install'] !== true) {
    const install = Bun.spawnSync(['bun', 'install'], { cwd: root, stdout: 'inherit', stderr: 'inherit' })
    installFailed = install.exitCode !== 0
  }
  // Only the move off kay renames the cookies; a later run moves an app between prunelle releases.
  if (moved && fromKay)
    console.log('Signed-in users sign in again and visitors answer the cookie banner again: prunelle names its cookies pru_session and pru_consent.')
  for (const line of res.manual)
    console.error(line)
  if (installFailed || res.manual.length > 0)
    return 1
  console.log('Next: prunelle check')
  return 0
}

if (import.meta.main)
  process.exit(await runUpgrade(Bun.argv.slice(2)))
