import type { BenchApp } from '../../apps'
import { join } from 'node:path'
import { ensureBuilt } from '../../shared/build'

const CLIENT = join(import.meta.dir, 'dist', 'client')
const ADAPTER = join(import.meta.dir, 'dist', 'adapter-node.js')

interface Server {
  init: (options: { env: Record<string, string | undefined>, read: (file: string) => ReadableStream }) => Promise<void>
  respond: (request: Request, options: { getClientAddress: () => string, platform: object }) => Promise<Response>
}

// The `server` the Node adapter's handler wraps, called with a web `Request`: it renders pages only, so its built scripts are served from the client build, as the adapter's handler does.
export async function createApp(): Promise<BenchApp> {
  await ensureBuilt(import.meta.dir, join('dist', 'index.js'), [join('node_modules', 'vite', 'bin', 'vite.js'), 'build'])

  const { server } = await import(ADAPTER) as { server: Server }

  await server.init({ env: process.env, read: file => Bun.file(join(CLIENT, file)).stream() })

  return {
    handle: async (request: Request) => {
      const { pathname } = new URL(request.url)

      if (pathname.startsWith('/_app/'))
        return new Response(Bun.file(join(CLIENT, pathname)), { headers: { 'content-type': 'text/javascript; charset=utf-8' } })

      return server.respond(request, { getClientAddress: () => '127.0.0.1', platform: {} })
    },
  }
}
