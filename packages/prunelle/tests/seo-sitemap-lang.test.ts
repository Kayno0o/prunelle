// #438: a page written in one language (`export const lang = 'fr'`) is one URL in the sitemap, with no translations listed.

import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { i18n } from '../../plugin-i18n/src/index'
import { seo } from '../../plugin-seo/src/index'
import { build } from '../src/build/index'

const tempDirs: string[] = []
afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

function app(): string {
  const root = mkdtempSync(join(tmpdir(), 'prunelle-seo-lang-'))
  tempDirs.push(root)
  mkdirSync(join(root, 'src/routes'), { recursive: true })
  writeFileSync(join(root, 'src/routes/index.tsx'), 'export const prerender = true\nexport default function Home() { return <h1>Home</h1> }\n')
  writeFileSync(join(root, 'src/routes/about.tsx'), 'export default function About() { return <h1>About</h1> }\n')
  writeFileSync(join(root, 'src/routes/legal.tsx'), 'export const lang = \'fr\'\nexport default function Legal() { return <h1>Mentions</h1> }\n')
  writeFileSync(join(root, 'src/routes/privacy.tsx'), 'export const prerender = true\nexport const lang = \'fr\'\nexport default function Privacy() { return <h1>Confidentialité</h1> }\n')
  return root
}

describe('@prunellejs/seo sitemap for single-language routes (#438)', () => {
  it('lists a route with its own language once, without locale copies or hreflang alternates', async () => {
    const root = app()
    await build({ root, plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en', site: 'https://example.test' }), seo({ site: 'https://example.test' })] })
    const sitemap = readFileSync(join(root, 'dist/public/sitemap.xml'), 'utf8')
    const entryOf = (path: string): string => sitemap.split('\n').find(line => line.includes(`<loc>https://example.test${path}</loc>`)) ?? ''

    // A translated page keeps its locale copies and its alternates.
    expect(entryOf('/about')).toContain('hreflang="fr"')
    expect(entryOf('/fr/about')).toContain('hreflang="en"')

    for (const path of ['/legal', '/privacy']) {
      expect(entryOf(path)).not.toBe('')
      expect(entryOf(path)).not.toContain('xhtml:link')
      expect(sitemap).not.toContain(`<loc>https://example.test/fr${path}</loc>`)
    }
  })
})
