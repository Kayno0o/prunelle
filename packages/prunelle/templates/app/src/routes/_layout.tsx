import type { LayoutProps } from 'prunelle'
import { Button, Cluster, Toaster } from '@prunellejs/ui'
import { Head } from 'prunelle'
import '../styles/app.css'

export default function Layout({ children, locals }: LayoutProps) {
  const user = locals.user
  return (
    <>
      <Head>
        <title>__APP_NAME__</title>
      </Head>
      <a href="#main" class="skip-link">Skip to content</a>
      <div class="wrap">
        <header data-layout="split" class="site-header">
          <a href="/" class="site-brand">__APP_NAME__</a>
          {user
            ? (
                <Cluster>
                  <Button href="/dashboard" variant="ghost" size="sm">{user.email}</Button>
                  <form action="/auth/signout" method="post">
                    <Button type="submit" variant="outline" size="sm">Sign out</Button>
                  </form>
                </Cluster>
              )
            : <Button href="/login" variant="outline" size="sm">Sign in</Button>}
        </header>
        <main id="main">{children}</main>
        <footer class="site-footer">
          <Cluster>
            <a href="/legal">Legal notice</a>
            <a href="/privacy">Privacy</a>
            <a href="/accessibilite" lang="fr">Accessibilité : non conforme</a>
          </Cluster>
        </footer>
      </div>
      <Toaster />
    </>
  )
}
