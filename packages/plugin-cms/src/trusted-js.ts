// The `prunelle` Trusted Types policy of the runtime (`prunelle/internal/trusted`), for the CMS's own browser scripts: under the default CSP the browser refuses a plain string written as HTML.

export const TRUSTED_HTML_JS = `
  const trustedHtml = (() => {
    const pass = { createHTML: (html) => html };
    try { return (self.trustedTypes && self.trustedTypes.createPolicy('prunelle', pass)) || pass; } catch (_err) { return pass; }
  })();
`
