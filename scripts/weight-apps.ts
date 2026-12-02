// The apps `bun run bench:weight` builds. Every first-party plugin is built by one of them, so a plugin that stops building or starts shipping JS fails CI.

import type { BunPlugin } from 'bun'
import type { PrunellePlugin } from 'prunelle/config'
import { analytics, custom } from '../packages/plugin-analytics/src/index'
import { cms } from '../packages/plugin-cms/src/index'
import { content } from '../packages/plugin-content/src/index'
import { createDb } from '../packages/plugin-db/src/index'
import { createFiles } from '../packages/plugin-files/src/index'
import { i18n } from '../packages/plugin-i18n/src/index'
import { createJobs } from '../packages/plugin-jobs/src/index'
import { mcp } from '../packages/plugin-mcp/src/index'
import { openapi } from '../packages/plugin-openapi/src/index'
import { otel } from '../packages/plugin-otel/src/index'
import { pwa } from '../packages/plugin-pwa/src/index'
import { search } from '../packages/plugin-search/src/index'
import { regions, spa } from '../packages/plugin-spa/src/index'
import { tailwind } from '../packages/plugin-tailwind/src/index'

export interface WeightApp {
  name: string
  dir: string
  /** Replaces the plugins of the app's config. */
  plugins?: () => PrunellePlugin[]
}

const noTailwind: BunPlugin = { name: 'weight-no-tailwind', setup() {} }

// bench-app with one more plugin on top of its own `regions()`: the page weights show what that plugin adds to a page that would ship 0 B, and the build proves it still builds.
const withPlugin = (name: string, plugin: () => PrunellePlugin | PrunellePlugin[]): WeightApp => ({
  name: `bench-app (+${name})`,
  dir: 'bench-app',
  plugins: () => [regions(), ...[plugin()].flat()],
})

// Each app under its own name; `bench-app (spa)` adds spa(), whose client entry every page loads, islands or not.
export const APPS: WeightApp[] = [
  { name: 'bench-app', dir: 'bench-app' },
  { name: 'bench-app (spa)', dir: 'bench-app', plugins: () => [regions(), spa()] },
  withPlugin('analytics', () => analytics({ provider: custom({ sendPageview() {}, requiresConsent: false }) })),
  withPlugin('cms', () => [content(), cms()]),
  withPlugin('db', () => createDb()),
  withPlugin('files', () => createFiles()),
  withPlugin('i18n', () => i18n({ locales: ['en', 'fr'], defaultLocale: 'en' })),
  withPlugin('jobs', () => createJobs()),
  withPlugin('mcp', () => mcp({ tools: {} })),
  withPlugin('openapi', () => openapi()),
  withPlugin('otel', () => otel({ endpoint: 'http://127.0.0.1:4318' })),
  withPlugin('pwa', () => pwa()),
  withPlugin('search',() => search()),
  withPlugin('tailwind', () => tailwind({ css: 'src/app.css', bunPlugin: noTailwind })),
  { name: 'bench-probes', dir: 'bench-probes' },
  { name: 'examples/noticeboard', dir: 'examples/noticeboard' },
  { name: 'examples/showcase', dir: 'examples/showcase' },
  { name: 'docs', dir: 'docs' },
]
