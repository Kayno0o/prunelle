// Every HTML string prunelle and its plugins write into the page goes through one Trusted Types policy, so the default CSP (`require-trusted-types-for 'script'`) can refuse the strings app code writes itself.
// The policy passes the string through: what it covers is HTML the app asked for in so many words (`innerHTML={html}`, a compiled template, a region swap).

interface HtmlPolicy { createHTML: (html: string) => string }

let policy: HtmlPolicy | undefined

function createPolicy(): HtmlPolicy {
  const pass = { createHTML: (html: string) => html }
  try {
    return (globalThis as { trustedTypes?: { createPolicy: (name: string, rules: HtmlPolicy) => HtmlPolicy } }).trustedTypes?.createPolicy('prunelle', pass) ?? pass
  }
  catch {
    // A CSP whose `trusted-types` leaves `prunelle` out refuses the policy; without `require-trusted-types-for` the plain string still works.
    return pass
  }
}

/** The HTML as a sink accepts it under Trusted Types: a `TrustedHTML` where the browser has them, the string itself elsewhere. */
export function trustedHtml(html: string): string {
  return (policy ??= createPolicy()).createHTML(html)
}
