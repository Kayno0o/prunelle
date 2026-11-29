import type { BuildPluginContext } from 'prunelle/config'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { icons } from '@prunellejs/icons/plugin'
import { images } from '@prunellejs/images'
import { seo } from '@prunellejs/seo'
import { ui } from '@prunellejs/ui/plugin'
import { defineConfig } from 'prunelle/config'
import { docs, SECTIONS } from './src/content'
import { COPY_CODE_SCRIPT } from './src/copy-code'
import { pageWeight } from './src/page-weight'

const SITE = process.env.SITE_URL ?? 'https://prunelle.kaynooo.fr'

const docsAssets = {
  name: 'prunelle-docs-assets',
  css: ['src/docs.css'],
  inlineScripts: [COPY_CODE_SCRIPT],
  build(ctx: BuildPluginContext) {
    const repoRoot = resolve(ctx.root, '..')
    // Emit root llms.txt at /llms.txt
    const llmsPath = resolve(repoRoot, 'llms.txt')
    const coreLlms = existsSync(llmsPath) ? readFileSync(llmsPath, 'utf8').trim() : ''
    if (coreLlms)
      ctx.emitPublic('llms.txt', `${coreLlms}\n`)

    // Emit raw Markdown endpoint for every doc page (e.g. /docs/plugins/auth.md)
    const entries = docs.all()
    const sectionLabels = new Map(SECTIONS.map(s => [s.id, s.label]))
    const fullParts: string[] = [
      `# Prunelle — Full Documentation & Package Reference\n\n> Complete Markdown corpus generated from ${SITE}. Individual pages are also available at \`${SITE}/docs/<slug>.md\`, and the 1-page summary is at \`${SITE}/llms.txt\`.`,
    ]

    if (coreLlms)
      fullParts.push(coreLlms)

    // Append all first-party plugin llms.txt references
    const packagesDir = resolve(repoRoot, 'packages')
    if (existsSync(packagesDir)) {
      const pluginRefs: string[] = []
      for (const dir of readdirSync(packagesDir).sort()) {
        if (dir === 'prunelle')
          continue
        const pluginLlms = join(packagesDir, dir, 'llms.txt')
        if (existsSync(pluginLlms))
          pluginRefs.push(readFileSync(pluginLlms, 'utf8').trim())
      }
      if (pluginRefs.length > 0)
        fullParts.push(pluginRefs.join('\n\n---\n\n'))
    }

    for (const entry of entries) {
      const pageMd = `# ${entry.data.title}\n\n> ${entry.data.description}\n\n${entry.body.trim()}\n`
      ctx.emitPublic(`docs/${entry.slug}.md`, pageMd)
      const sec = sectionLabels.get(entry.data.section) ?? entry.data.section
      fullParts.push(`# ${entry.data.title}\n\n> Section: ${sec} | Source: ${SITE}/docs/${entry.slug}.md\n> ${entry.data.description}\n\n${entry.body.trim()}`)
    }

    ctx.emitPublic('llms-full.txt', `${fullParts.join('\n\n---\n\n')}\n`)
  },
}

export default defineConfig({
  site: SITE,
  lang: 'en',
  // The legal notice waits on the host's name, address and phone (kaynooo/prunelle#107).
  compliance: { legalNotice: false },
  plugins: [
    ui({ grammar: 'prunelle', emitGrammars: true }),
    docsAssets,
    icons(),
    images({
      card: {
        site: SITE,
        background: '#130e16',
        color: '#f8f4ee',
        accent: '#e5c068',
        fontFamily: 'Fraunces, Georgia, serif',
      },
    }),
    seo({
      site: SITE,
      name: 'prunelle',
      titleTemplate: '%s | prunelle',
      description: 'Prunelle — Bun-native TSX framework with zero-directive automatic islands, fine-grained .value signals, flat-string SSR, and single-binary deploys.',
      favicon: 'public/favicon.svg',
      fonts: [
        { family: 'Fraunces', src: '@fontsource/fraunces/files/fraunces-latin-500-normal.woff2', weight: 500 },
      ],
      redirects: {
        '/docs': '/docs/getting-started/introduction',
        '/benchmarks': '/docs/production/benchmarks',
      },
      extraUrls: () => [
        '/grammars',
        '/accessibilite',
        ...docs.paths('/docs'),
      ],
    }),
    pageWeight(),
  ],
})
