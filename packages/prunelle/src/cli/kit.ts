// Full @kaynooo/cli-kit integration for help, typo hints, completions, plugin commands and error formatting.

import type { Cli, Commands } from '@kaynooo/cli-kit'
import { Exit, parse, runCli as runKit } from '@kaynooo/cli-kit'
import type { PrunellePlugin } from '../plugins/types'
import { builtinCommands, takeRoot } from './commands'

type PluginCommand = NonNullable<PrunellePlugin['commands']>[string]

// The plugin commands of the app's prunelle.config.ts, read only when the first word names no built-in command (or for --help and completion).
function pluginCommands(cwd: string): (words: string[]) => Promise<Commands> {
  return async (words) => {
    const help = words.includes('--help') || words.includes('-h')
    const { loadConfig } = await import('../plugins/index')
    let config: Awaited<ReturnType<typeof loadConfig>>
    try {
      config = await loadConfig(takeRoot(words.filter(word => word !== '--help' && word !== '-h'), cwd).root)
    }
    catch (error) {
      // `prunelle --help` and completion still list the built-ins; the command typed names why its config did not load.
      const name = words[0]
      if (help || name === undefined || name.startsWith('-'))
        return {}
      const reason = error instanceof Exit ? error : new Exit(error instanceof Error ? error.message : String(error), 1)
      return { [name]: { summary: '', hidden: true, run: async () => { throw reason } } }
    }
    // A command several plugins declare, such as two mcp() endpoints' `mcp-footprint`, runs each of theirs in config order.
    const declared = new Map<string, { owners: string[], runs: PluginCommand[] }>()
    for (const plugin of config.plugins ?? []) {
      for (const [name, run] of Object.entries(plugin.commands ?? {})) {
        const entry = declared.get(name) ?? { owners: [], runs: [] }
        entry.owners.push(plugin.name)
        entry.runs.push(run)
        declared.set(name, entry)
      }
    }
    const commands: Commands = {}
    for (const [name, { owners, runs }] of declared) {
      const owner = owners.length === 1 ? `the ${owners[0]} plugin` : `the ${owners.slice(0, -1).join(', ')} and ${owners.at(-1)} plugins`
      commands[name] = {
        summary: `command of ${owner}`,
        run: async (args) => {
          // Only --help is the kit's to read: the plugin parses its own arguments.
          parse(args.filter(arg => arg === '--help' || arg === '-h'), `prunelle ${name} [args...]: the ${name} command of ${owner}`, {
            root: { type: 'string', description: 'the app directory (default: the current one)' },
          })
          const taken = takeRoot(args, cwd)
          for (const run of runs)
            await run(taken.rest, taken.root, { store: config.store })
          return 0
        },
      }
    }
    return commands
  }
}

export function prunelleCli(cwd = process.cwd()): Cli {
  return {
    name: 'prunelle',
    about: 'the Bun-native full-stack web framework',
    commands: builtinCommands(cwd),
    extraCommands: pluginCommands(cwd),
    // A public framework writes no usage log into its users' home.
    usage: false,
  }
}

export function runKitCli(argv: readonly string[], cwd?: string): Promise<number> {
  return runKit(prunelleCli(cwd), [...argv])
}
