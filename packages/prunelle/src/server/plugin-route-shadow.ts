// A plugin route is matched before the app's pages, so one at a page's path answers in its place: start and `prunelle check` refuse the pair.

export interface PluginRouteClaim { plugin: string, method: string, path: string }

const PAGE_METHODS = new Set(['GET', 'HEAD', 'ALL'])
const withoutTrailingSlash = (path: string): string => path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path

/** What `prunelle: ...` says for each page file a plugin route answers instead of, one line per pair. */
export function shadowedPages(pages: readonly { path: string, file: string }[], claims: readonly PluginRouteClaim[]): { plugin: string, method: string, path: string, file: string }[] {
  const shadowed: { plugin: string, method: string, path: string, file: string }[] = []
  for (const claim of claims) {
    if (!PAGE_METHODS.has(claim.method.toUpperCase()))
      continue
    for (const page of pages) {
      if (withoutTrailingSlash(page.path) === withoutTrailingSlash(claim.path))
        shadowed.push({ plugin: claim.plugin, method: claim.method.toUpperCase(), path: page.path, file: page.file })
    }
  }
  return shadowed
}

export function shadowMessage(shadow: { plugin: string, method: string, path: string, file: string }): string {
  return `plugin "${shadow.plugin}" serves ${shadow.method} ${shadow.path}, which hides the page ${shadow.file} (plugin routes are matched before pages): move the page, or change the path the plugin serves.`
}
