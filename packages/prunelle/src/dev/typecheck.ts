// `prunelle dev` typechecks the app in the background after each rebuild: rebuilds during a run fold into one more run, and `report` hears the errors only when they change.

import type { TypecheckError } from '../cli/typecheck'
import { formatTypecheckError, runTypecheck, typeErrors } from '../cli/typecheck'

export interface DevTypecheck {
  schedule: () => void
  stop: () => void
}

export function createDevTypecheck(root: string, report: (errors: TypecheckError[]) => void, run: typeof runTypecheck = runTypecheck): DevTypecheck {
  let running = false
  let again = false
  let stopped = false
  let last = ''

  async function once(): Promise<void> {
    running = true
    try {
      const { output } = await run(root)
      const errors = output === undefined ? [] : typeErrors(output, root)
      const key = errors.map(formatTypecheckError).join('\n')
      if (!stopped && key !== last) {
        last = key
        report(errors)
      }
    }
    finally {
      running = false
    }
    if (again && !stopped) {
      again = false
      await once()
    }
  }

  return {
    schedule() {
      if (running)
        again = true
      else
        once().catch(err => console.error(`[prunelle dev] typecheck failed: ${err instanceof Error ? err.message : String(err)}`))
    },
    stop() {
      stopped = true
    },
  }
}

/** Prints type errors in the terminal and sends their count and the first one to the open pages, which show them in a badge. */
export function reportTypeErrors(broadcast: (payload: string) => void): (errors: TypecheckError[]) => void {
  return (errors) => {
    if (errors.length > 0)
      console.error(`[prunelle dev] ${errors.length === 1 ? '1 type error' : `${errors.length} type errors`}:\n${errors.map(formatTypecheckError).join('\n')}`)
    else
      console.log('[prunelle dev] no type errors left')
    const first = errors[0]
    broadcast(`types:${JSON.stringify({ count: errors.length, first: first?.file === undefined ? first?.message : `${first.file}:${first.line}:${first.col} ${first.message}` })}`)
  }
}
