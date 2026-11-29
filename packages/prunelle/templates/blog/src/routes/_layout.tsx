import type { PrunelleChild } from 'prunelle'
import { Head } from 'prunelle'
import '../styles/app.css'

export default function Layout({ children }: { children: PrunelleChild }) {
  return (
    <>
      <Head>
        <title>__APP_NAME__</title>
      </Head>
      <a href="#main" class="skip-link">Skip to content</a>
      <div class="wrap">
        <header data-layout="split" class="site-header">
          <a href="/" class="site-brand">__APP_NAME__</a>
          <a href="/rss.xml" class="site-rss">RSS</a>
        </header>
        <main id="main">{children}</main>
        <footer class="site-footer">
          <a href="/legal">Legal notice</a>
          <a href="/accessibilite" lang="fr">Accessibilité : non conforme</a>
        </footer>
      </div>
    </>
  )
}
