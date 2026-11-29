// Markdown preview renderer for @prunellejs/cms, sanitized like @prunellejs/content renders the published page.

import { sanitizeMarkdownHtml } from 'prunelle/internal/server'

/** Renders Markdown to sanitized HTML using Bun's native Zig Markdown engine. */
export function renderMarkdownPreview(markdown: string): string {
  if (markdown.trim() === '')
    return ''
  const rawHtml = Bun.markdown.html(markdown, {
    tables: true,
    strikethrough: true,
    tasklists: true,
    autolinks: true,
  })
  return sanitizeMarkdownHtml(rawHtml)
}
