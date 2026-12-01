import type { BenchApp } from '../../apps'
import { join } from 'node:path'
import { createServer } from 'prunelle/server'

// The app is `bench-app`, the one `bun run bench:weight` gates, built by the harness before it is served.
const ROOT = join(import.meta.dir, '..', '..', '..', 'bench-app')

export async function createApp(): Promise<BenchApp> {
  const app = await createServer({ root: ROOT })

  return { handle: async request => app.handle(request), serve: port => app.serve(port) }
}
