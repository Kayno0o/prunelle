// @prunellejs/i18n link rewriting reaches single-language routes, and its link script only pages whose islands render a link (#443); the hydrated case is in i18n-links-443-browser.test.ts.

import { describe, expect, test } from 'bun:test'

import { i18n } from '../../plugin-i18n/src/index'
import { spa } from '../../plugin-spa/src/index'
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

  test('a link rendered through a barrel, a lazy import(), a formaction or an unanalysed file still gets the script', async () => {
    const menu = (extra: string) => `import { signal } from 'prunelle'
export function Menu() {
  const open = signal(false)
  return <div><button onClick={() => { open.value = !open.value${extra} }}>Menu</button></div>
}
`
    const route = (component: string) => `import { Menu } from '../components/${component}'\nexport default function P() { return <main><Menu /></main> }`
    const root = appWith({
      'src/components/Nav.tsx': `export function NavLink() { return <a href="/about">About</a> }\n`,
      'src/components/links.ts': `export { NavLink } from './Nav'\n`,
      'src/components/Barrel.tsx': `import { signal } from 'prunelle'
import { NavLink } from './links'
export function Menu() {
  const open = signal(false)
  return <div><button onClick={() => { open.value = !open.value }}>Menu</button>{open.value ? <NavLink /> : null}</div>
}
`,
      'src/components/Lazy.tsx': menu('; void import(\'./Nav\')'),
      'src/components/Action.tsx': `import { signal } from 'prunelle'
export function Menu() {
  const open = signal(false)
  return <form method="post"><button formaction="/about" onClick={() => { open.value = !open.value }}>Go</button></form>
}
`,
      'src/components/Quiet.tsx': menu(''),
      'src/routes/barrel.tsx': route('Barrel'),
      'src/routes/lazy.tsx': route('Lazy'),
      'src/routes/action.tsx': route('Action'),
      'src/routes/quiet.tsx': route('Quiet'),
    })
    const app = await testApp({ root, plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en' })] })
    try {
      for (const page of ['barrel', 'lazy', 'action'])
        expect(await (await app.get(`/fr/${page}`)).text(), page).toContain('data-p="/_pru"')
      expect(await (await app.get('/fr/quiet')).text()).not.toContain('data-p=')
    }
    finally {
      await app.dispose()
    }
  })
})

describe('pages that swap or re-render', () => {
  test('with spa() every page carries the script when some route has an island link, and so does the page a no-JS POST lands on', async () => {
    const root = appWith({
      'src/components/Menu.tsx': `import { signal } from 'prunelle'
export function Menu() {
  const open = signal(false)
  return <div><button onClick={() => { open.value = !open.value }}>Menu</button>{open.value ? <a href="/about">Late</a> : null}</div>
}
`,
      'src/routes/plain.tsx': `export default function Plain() { return <main><p>No island</p></main> }`,
      'src/routes/linked.tsx': `import { action } from 'prunelle/server'
import { Menu } from '../components/Menu'
export const send = action(async () => ({ ok: false }))
export default function Linked() { return <main><form method="post" action={send.url}><button>Send</button></form><Menu /></main> }`,
    })
    const app = await testApp({ root, plugins: [spa(), i18n({ locales: ['en', 'fr'], defaultLocale: 'en' })] })
    try {
      expect(await (await app.get('/fr/plain')).text()).toContain('data-p="/_pru"')
      const action = (await app.import('src/routes/linked.tsx') as { send: Parameters<typeof app.submitForm>[0] }).send
      expect(await (await app.submitForm(action, {}, '/fr/linked')).text()).toContain('data-p="/_pru"')
    }
    finally {
      await app.dispose()
    }
  })
})
