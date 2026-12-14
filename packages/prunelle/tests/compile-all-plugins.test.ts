import { describe, expect, it } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { build } from '../src/build/index'
import { startCompiled } from './helpers/compiled'
import { linkWorkspacePackages, useTempFixtures } from './helpers/fixtures'

const { makeTemp } = useTempFixtures()

// @prunellejs/tailwind is left out: it needs bun-plugin-tailwind and tailwindcss, which the workspace does not install.
// @prunellejs/upgrade is a CLI, not a plugin.
const CONFIG = (dataDir: string): string => `
import { defineConfig } from 'prunelle/config'
import { analytics, custom } from '@prunellejs/analytics'
import { createAuth } from '@prunellejs/auth'
import { sqliteAuthStore } from '@prunellejs/auth/sqlite'
import { content } from '@prunellejs/content'
import { createDb } from '@prunellejs/db'
import { createFiles, diskFiles } from '@prunellejs/files'
import { i18n } from '@prunellejs/i18n'
import { icons } from '@prunellejs/icons/plugin'
import { images } from '@prunellejs/images/plugin'
import { createJobs } from '@prunellejs/jobs'
import { createRooms } from '@prunellejs/live'
import { createMailer } from '@prunellejs/mail'
import { mcp, mcpTool } from '@prunellejs/mcp'
import { openapi } from '@prunellejs/openapi'
import { otel } from '@prunellejs/otel'
import { pwa } from '@prunellejs/pwa'
import { search } from '@prunellejs/search'
import { seo } from '@prunellejs/seo'
import { spa } from '@prunellejs/spa'
import { ui } from '@prunellejs/ui/plugin'

const data = ${JSON.stringify(dataDir)}
const secret = 'compile-all-plugins-secret-0123456789'

export default defineConfig({
  site: 'https://example.com',
  lang: 'en',
  compliance: { legalNotice: false },
  plugins: [
    analytics({ provider: custom({ sendPageview: () => {}, requiresConsent: false }), secret }),
    createAuth({ secret, store: sqliteAuthStore(data + '/auth.db') }),
    content(),
    createDb({ url: data + '/app.db' }),
    createFiles({ store: diskFiles(data + '/files'), secret }),
    i18n({ locales: ['en'], defaultLocale: 'en' }),
    icons({ sets: { demo: { prefix: 'demo', width: 24, height: 24, icons: { arrow: { body: '<path d="M5 12h14"/>' } } } } }),
    images(),
    createJobs({ db: data + '/jobs.db' }),
    createRooms<string>(),
    createMailer({ optional: true }),
    mcp({ token: 'compile-all-plugins-token', tools: { ping: mcpTool({ description: 'Ping.', handler: () => 'pong' }) } }),
    openapi(),
    otel(),
    pwa(),
    search(),
    seo(),
    spa(),
    ui(),
  ],
})
`

describe('every first-party plugin in a compiled binary', () => {
  it('builds with --compile without oxc-parser installed in the app, boots and serves a route', async () => {
    const root = makeTemp('prunelle-compile-all-')
    linkWorkspacePackages(root)
    const runDir = makeTemp('prunelle-compile-all-run-')
    const dataDir = join(runDir, 'data')
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(join(root, 'prunelle.config.ts'), CONFIG(dataDir))
    mkdirSync(join(root, 'src/routes'), { recursive: true })
    writeFileSync(join(root, 'src/routes/index.tsx'), `export default function Home() { return <main><h1>Home</h1></main> }\n`)
    const binPath = join(runDir, 'server-bin')

    await build({ root, compile: binPath })

    expect(readFileSync(join(root, 'dist/server/_entry.js'), 'utf8')).not.toContain('oxc-parser')
    const server = await startCompiled(binPath, runDir)
    try {
      const res = await fetch(`${server.url}/`)
      expect(res.status).toBe(200)    }
    finally {
      await server.stop()
    }
  }, 120_000)
})
