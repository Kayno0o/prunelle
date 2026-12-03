import type { LayoutProps } from 'prunelle'
import { Head } from 'prunelle'
import { Toaster } from '@prunellejs/ui'
import { GrammarSwitcher } from '../components/GrammarSwitcher'

export default function Layout({ children, locals }: LayoutProps) {
  return (
    <>
      <Head>
        <title>Prunelle — @prunellejs/ui Grammar Switcher & @prunellejs/auth Showcase</title>
        <link id="pru-grammar" rel="stylesheet" href="/grammars/editorial.css" />
        <style>{`
          html { background: var(--ui-paper, #fff); transition: background 180ms ease; }
          body { margin: 0; background: transparent; color: var(--ui-ink, #111); font-family: var(--ui-font-body, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Noto Sans', 'Helvetica Neue', Arial, sans-serif); transition: color 180ms ease; }
          .shell { max-width: 68rem; margin: 0 auto; padding: 1.5rem 1.25rem 4rem; }
          .topbar { padding-bottom: 1.25rem; margin-bottom: 2rem; border-bottom: 1px solid var(--ui-line, #ddd); }
          .skip-link { position: absolute; inset-inline-start: 1rem; top: -6rem; z-index: 100; padding: 0.6rem 1rem; background: var(--ui-paper, #fff); color: var(--ui-ink, #111); border: 1px solid var(--ui-line, #ddd); }
          .skip-link:focus { top: 1rem; }
        `}</style>
      </Head>
      <a href="#main" class="skip-link">Skip to content</a>
      <div class="shell">
        <header class="topbar" data-layout="split">
          <div data-layout="cluster">
            <strong>Prunelle UI</strong>
            <GrammarSwitcher initial="editorial" />
          </div>
          <nav data-layout="cluster">
            <a data-ui="button" data-variant="ghost" data-size="sm" href="/">Showcase</a>
            <a data-ui="button" data-variant="ghost" data-size="sm" href="/account">
              {locals?.user ? locals.user.email : 'Account (guarded)'}
            </a>
          </nav>
        </header>
        <main id="main">{children}</main>
      </div>
      <Toaster />
    </>
  )
}
