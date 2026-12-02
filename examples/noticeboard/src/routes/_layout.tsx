import type { LayoutProps } from 'prunelle'
import { Button, Cluster, Toaster } from '@prunellejs/ui'
import { Head } from 'prunelle'

export default function Layout({ children, locals }: LayoutProps) {
  const user = locals.user
  return (
    <>
      <Head>
        <title>Noticeboard — Prunelle</title>
        <style>{`
          body { margin: 0; background: var(--ui-paper); color: var(--ui-ink); font-family: var(--ui-font-body); }
          .nb-header { border-bottom: 1px solid var(--ui-line); padding: 0.9rem 1.25rem; }
          .nb-inner { max-width: 48rem; margin: 0 auto; }
          .nb-main { max-width: 48rem; margin: 0 auto; padding: 1.75rem 1.25rem 4rem; }
          .nb-brand { font-family: var(--ui-font-display); font-size: 1.35rem; font-weight: 700; text-decoration: none; color: inherit; }
          .skip-link { position: absolute; inset-inline-start: 1rem; top: -6rem; z-index: 100; padding: 0.6rem 1rem; background: var(--ui-paper); color: var(--ui-ink); border: 1px solid var(--ui-line); }
          .skip-link:focus { top: 1rem; }
        `}</style>
      </Head>
      <a href="#main-content" class="skip-link">Skip to content</a>
      <header class="nb-header">
        <nav class="nb-inner" data-layout="split" aria-label="Main navigation">
          <a class="nb-brand" href="/">Noticeboard</a>
          {user
            ? (
                <Cluster>
                  <span id="signed-in-user">{user.name || user.email}</span>
                  <form action="/auth/signout" method="post">
                    <Button type="submit" variant="ghost" size="sm">Sign out</Button>
                  </form>
                </Cluster>
              )
            : (
                <Cluster>
                  <Button href="/login" variant="outline" size="sm">Sign in / Join</Button>
                </Cluster>
              )}
        </nav>
      </header>
      <main id="main-content" class="nb-main">
        {children}
      </main>
      <Toaster />
    </>
  )
}
