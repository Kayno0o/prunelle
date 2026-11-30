import type { PrunelleChild } from 'prunelle'
import { Mark } from '../components/Mark'
import { SearchIsland } from '../components/SearchIsland'
import { getFlatNav } from '../content'

export default function Layout({ children, url }: { children: PrunelleChild, url: URL }) {
  const pathname = url.pathname
  const searchItems = getFlatNav().map(item => ({
    id: item.slug,
    label: item.title,
    href: item.href,
    section: item.sectionLabel,
  }))

  return (
    <>
      <a class="skip-link" href="#main" lang="en">Skip to content</a>
      <header class="mast" lang="en">
        <a class="brand" href="/">
          <Mark />
          prunelle
        </a>
        <nav class="mast-nav" aria-label="Main navigation">
          <a href="/docs/getting-started/introduction" aria-current={pathname.startsWith('/docs') && pathname !== '/docs/production/benchmarks' ? 'page' : undefined}>Docs</a>
          <a class="mast-hide-sm" href="/docs/production/benchmarks" aria-current={pathname === '/docs/production/benchmarks' ? 'page' : undefined}>Benchmarks</a>
          <a href="/grammars" aria-current={pathname === '/grammars' ? 'page' : undefined}>Grammars</a>
          <a class="mast-hide-sm" href="/llms.txt">llms.txt</a>
          <SearchIsland items={searchItems} />
        </nav>
      </header>
      <main id="main">{children}</main>
      <p class="visually-hidden" role="status" data-copy-status="" lang="en"></p>
      <footer class="colophon" lang="en">
        <a class="brand" href="/">
          <Mark />
          prunelle
        </a>
        <p>
          Titles in Fraunces, text in your system's sans.
          {' '}
          <span data-page-weight=""></span>
          {' '}
          MIT,
          {' '}
          <a href="https://github.com/Kayno0o/prunelle">source on GitHub</a>
          .
          {' '}
          <a href="/docs/production/benchmarks">Benchmarks</a>
          , and
          {' '}
          <a href="/llms.txt">llms.txt</a>
          {' '}
          for agents.
          {' '}
          <a href="/legal">Legal notice</a>
          .
          {' '}
          <a href="/accessibilite" lang="fr">Accessibilité : totalement conforme</a>
        </p>
      </footer>
    </>
  )
}
