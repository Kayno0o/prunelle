<script lang="ts">
  import { page } from '$app/state'

  const { children } = $props()
  // Marks the link to the page shown, as kay does by itself.
  const current = (path: string) => page.url.pathname === path ? 'page' : undefined
</script>

<header class="site"><a class="brand" href="/" aria-current={current('/')}>Bench shop</a><nav><a href="/" aria-current={current('/')}>Products</a><a href="/table" aria-current={current('/table')}>Table</a></nav></header><main>{@render children()}</main><footer><p>Rendered for the benchmark</p></footer>
