// @prunellejs/i18n link rewriting reaches single-language routes, and its link script only pages whose islands render a link (#443); the hydrated case is in i18n-links-443-browser.test.ts.

import { describe, expect, test } from 'bun:test'

import { i18n } from '../../plugin-i18n/src/index'
import { testApp } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

const { makeApp: appWith } = useTempFixtures('prunelle-i18n-links-')

const LINKS = `<nav><a href="/about">About</a><a href="/about?x=1#top">Query</a></nav>`

describe('single-language routes', () => {
  test('a link on a page with its own lang follows the locale prefix of the URL, like any page', async () => {
    const root = appWith({
      'src/routes/about.tsx': `export default function About() { return <main><h1>About</h1></main> }`,
      'src/routes/legal.tsx': `export const lang = 'fr'\nexport default function Legal() { return <main><h1>Legal</h1>${LINKS}</main> }`,
    })
    const app = await testApp({ root, plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en' })] })
    try {
      const prefixed = await (await app.get('/fr/legal')).text()
      expect(prefixed).toContain('<html lang="fr"')
      expect(prefixed).toContain('href="/fr/about"')
      expect(prefixed).toContain('href="/fr/about?x=1#top"')
      const plain = await (await app.get('/legal')).text()
      expect(plain).toContain('<html lang="fr"')
      expect(plain).toContain('href="/about"')
    }
    finally {
      await app.dispose()
    }
  })
})

describe('islands', () => {
  test('the script goes only into a page whose islands render a link or a form', async () => {
    const root = appWith({
      'src/components/Counter.tsx': `import { signal } from 'prunelle'
export function Counter() {
  const n = signal(0)
  return <button onClick={() => { n.value++ }}>{n.value}</button>
}
`,
      'src/components/Nav.tsx': `export function NavLink() { return <a href="/about">About</a> }
`,
      'src/components/Menu.tsx': `import { signal } from 'prunelle'
import { NavLink } from './Nav'
export function Menu() {
  const open = signal(false)
  return <div><button onClick={() => { open.value = !open.value }}>Menu</button>{open.value ? <NavLink /> : null}</div>
}
`,
      'src/routes/quiet.tsx': `import { Counter } from '../components/Counter'\nexport default function Quiet() { return <main><Counter /></main> }`,
      'src/routes/linked.tsx': `import { Menu } from '../components/Menu'\nexport default function Linked() { return <main><Menu /></main> }`,
      'src/routes/plain.tsx': `export default function Plain() { return <main><p>No island</p></main> }`,
    })
    const app = await testApp({ root, plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en' })] })
    try {
      expect(await (await app.get('/fr/quiet')).text()).not.toContain('data-p=')
      expect(await (await app.get('/fr/plain')).text()).not.toContain('data-p=')
      expect(await (await app.get('/fr/linked')).text()).toContain('data-p="/_pru"')
    }
    finally {
      await app.dispose()
    }
  })
})
