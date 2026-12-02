// The `prunelle` Trusted Types policy of the runtime (`packages/prunelle/src/dom/trusted.ts`), kept apart so a page with islands does not load a shared chunk for it: under the default CSP the browser refuses a plain string written as HTML.

interface HtmlPolicy { createHTML: (html: string) => string }

let policy: HtmlPolicy | undefined

function createPolicy(): HtmlPolicy {
  const pass = { createHTML: (html: string) => html }
  try {
    return (globalThis as { trustedTypes?: { createPolicy: (name: string, rules: HtmlPolicy) => HtmlPolicy } }).trustedTypes?.createPolicy('prunelle', pass) ?? pass
  }
  catch {
    return pass
  }
}

export function trustedHtml(html: string): string {
  return (policy ??= createPolicy()).createHTML(html)
}
