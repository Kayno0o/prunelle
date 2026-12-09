import type { ParentProps } from 'solid-js'
import { Router, useLocation } from '@solidjs/router'
import { FileRoutes } from '@solidjs/start/router'
import { Suspense } from 'solid-js'

// Marks the link to the page shown, as kay does by itself.
function Layout(props: ParentProps) {
  const location = useLocation()
  const current = (path: string) => location.pathname === path ? 'page' : undefined

  return (
    <>
      <header class="site">
        <a class="brand" href="/" aria-current={current('/')}>Bench shop</a>
        <nav>
          <a href="/" aria-current={current('/')}>Products</a>
          <a href="/table" aria-current={current('/table')}>Table</a>
        </nav>
      </header>
      <main>
        <Suspense>{props.children}</Suspense>
      </main>
      <footer>
        <p>Rendered for the benchmark</p>
      </footer>
    </>
  )
}

export default function App() {
  return (
    <Router root={Layout}>
      <FileRoutes />
    </Router>
  )
}
