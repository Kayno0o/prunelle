import type { BenchApp } from '../../apps'
import { join } from 'node:path'
import { ensureBuilt } from '../../shared/build'

const OUTPUT = join(import.meta.dir, '.output')
const SERVER = join(OUTPUT, 'server', 'index.mjs')

// Nitro's handler renders pages and server functions only; its built scripts are served from the public output, as its Node server does.
export async function createApp(): Promise<BenchApp> {
  await ensureBuilt(import.meta.dir, SERVER, [join('node_modules', 'vite', 'bin', 'vite.js'), 'build'])

  const { default: server } = await import(SERVER) as { default: { fetch: BenchApp['handle'] } }

  return {
    handle: async (request: Request) => {
      const asset = Bun.file(join(OUTPUT, 'public', new URL(request.url).pathname))

      if (new URL(request.url).pathname.startsWith('/_build/') && await asset.exists())
        return new Response(asset, { headers: { 'content-type': 'text/javascript; charset=utf-8' } })

      return server.fetch(request)
    },
  }
}
