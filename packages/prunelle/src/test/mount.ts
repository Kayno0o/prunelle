// `browser.mount()`: one component alone on an empty page, built by `prunelle build` and hydrated as the app's own pages are.

import type { TestApp, TestAppOptions } from './index'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { testApp } from './index'

export interface MountedApp {
  readonly app: TestApp
  readonly origin: string
  close: () => Promise<void>
}

const EXPORT_NAME_RE = /^[A-Z_$][\w$]*$/i

/** Builds the app with a routes folder holding one page, which renders the component with the props the `props` query parameter carries as JSON. */
export async function serveMount(options: TestAppOptions, file: string, exportName: string): Promise<MountedApp> {
  const root = resolve(options.root)
  const component = resolve(root, file)
  if (!existsSync(component))
    throw new Error(`prunelle: browser.mount("${file}"): no such file: give the component's path from the app's root.`)
  if (exportName !== 'default' && !EXPORT_NAME_RE.test(exportName))
    throw new Error(`prunelle: browser.mount("${file}"): \`export\` must be the name of an export, got "${exportName}".`)
  const cacheDir = join(root, '.prunelle-cache')
  mkdirSync(cacheDir, { recursive: true })
  const dir = mkdtempSync(join(cacheDir, 'mount-'))
  const routesDir = join(dir, 'routes')
  mkdirSync(routesDir)
  const binding = exportName === 'default' ? 'Mounted' : `{ ${exportName} as Mounted }`
  writeFileSync(join(routesDir, 'index.tsx'), `import ${binding} from ${JSON.stringify(component)}\n\nexport default function Mount({ url }: { url: URL }) {\n  return <Mounted {...JSON.parse(url.searchParams.get('props') ?? '{}')} />\n}\n`)
  let app: TestApp
  try {
    app = await testApp({ ...options, routesDir, minify: options.minify ?? true })
  }
  catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
  const server = app.app.serve(0, '127.0.0.1')
  return {
    app,
    origin: `http://127.0.0.1:${server.port}`,
    async close() {
      server.stop(true)
      try {
        await app.dispose()
      }
      finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  }
}
