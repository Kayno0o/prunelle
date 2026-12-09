// The first-party plugins prunelle does not yet keep stable (#501): each may break in any minor, outside the two-week cadence, until it has passed its hardening. Moving one to stable is its own commit, so the release notes list it.

const EXPERIMENTAL_PACKAGES: ReadonlySet<string> = new Set([
  '@prunellejs/analytics',
  '@prunellejs/auth',
  '@prunellejs/db',
  '@prunellejs/files',
  '@prunellejs/jobs',
  '@prunellejs/live',
  '@prunellejs/mail',
  '@prunellejs/mcp',
  '@prunellejs/openapi',
  '@prunellejs/otel',
  '@prunellejs/pwa',
  '@prunellejs/search',
  '@prunellejs/spa',
  '@prunellejs/upgrade',
])

/** Whether `pkg`, a package name, is in the experimental tier. */
export function isExperimentalPackage(pkg: string): boolean {
  return EXPERIMENTAL_PACKAGES.has(pkg)
}

/** The experimental packages among the app's plugins, each once, in config order: a plugin named `@prunellejs/db:migrations` counts as `@prunellejs/db`. */
export function experimentalPlugins(plugins: readonly { name: string }[]): string[] {
  const found = new Set<string>()
  for (const { name } of plugins) {
    const pkg = name.split(':')[0]!
    if (EXPERIMENTAL_PACKAGES.has(pkg))
      found.add(pkg)
  }
  return [...found]
}

/** The line `prunelle check` prints once per run when the app uses experimental plugins. */
export function experimentalNote(packages: readonly string[]): string | undefined {
  if (packages.length === 0)
    return undefined
  const names = packages.length === 1 ? packages[0]! : `${packages.slice(0, -1).join(', ')} and ${packages.at(-1)!}`
  return `prunelle check: ${names} ${packages.length === 1 ? 'is' : 'are'} experimental, so ${packages.length === 1 ? 'it' : 'they'} may break in any minor release: read the release notes before upgrading.`
}
