// Dev-only outbox and live template preview rendering (`/_pru/mail` and `/_pru/mail.json`).
// Never emits inline `style="..."` attributes so Prunelle's strict CSP style hash covers the entire page.

import type { MailPreviewEntry, RenderedMailPreview, SentMail } from './types'
import { esc, escAttr } from 'prunelle/server'
import { renderMail } from './render'

const MAIL_OUTBOX_CSS = [
  'body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Noto Sans","Helvetica Neue",Arial,sans-serif;max-width:52rem;margin:2rem auto;padding:0 1rem;background:#f9fafb;color:#111827}',
  'h1{margin:0 0 1.25rem;font-size:1.5rem}',
  '.section-title{margin:2rem 0 .75rem;font-size:1.1rem;color:#374151;border-bottom:1px solid #e5e7eb;padding-bottom:.35rem}',
  'article{border:1px solid #e5e7eb;border-radius:8px;padding:1rem;margin-bottom:1rem;background:#fff}',
  'h2{margin:0 0 .25rem;font-size:1rem}',
  '.meta,.empty{margin:0 0 .5rem;font-size:.85rem;color:#6b7280}',
  '.error{margin:0 0 .5rem;font-size:.85rem;color:#b91c1c;background:#fef2f2;padding:.5rem;border-radius:4px}',
  'iframe{width:100%;min-height:18rem;border:1px solid #f3f4f6;border-radius:4px;background:#fff}',
  'details{margin-top:.5rem}',
  'summary{cursor:pointer;font-size:.8rem;color:#4b5563;user-select:none}',
  'pre{margin:.4rem 0 0;white-space:pre-wrap;font-size:.85rem;background:#f9fafb;padding:.65rem;border-radius:4px;border:1px solid #f3f4f6}',
].join('')

export async function renderPreviewEntries(entries: readonly MailPreviewEntry[], lang?: string): Promise<RenderedMailPreview[]> {
  const results: RenderedMailPreview[] = []
  const renderOpts = lang !== undefined ? { lang } : undefined
  for (const entry of entries) {
    const subject = entry.subject ?? entry.name
    try {
      const rendered = await renderMail(entry.render(), renderOpts)
      results.push({
        name: entry.name,
        subject,
        ...(entry.props !== undefined ? { props: entry.props } : {}),
        html: rendered.html,
        text: rendered.text,
      })
    }
    catch (err) {
      results.push({
        name: entry.name,
        subject,
        ...(entry.props !== undefined ? { props: entry.props } : {}),
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return results
}

function renderSentArticle(m: SentMail): string {
  const metaParts = [
    `From: ${esc(m.from)} → To: ${esc(m.to.join(', '))}`,
    ...(m.cc !== undefined && m.cc.length > 0 ? [`Cc: ${esc(m.cc.join(', '))}`] : []),
    ...(m.bcc !== undefined && m.bcc.length > 0 ? [`Bcc: ${esc(m.bcc.join(', '))}`] : []),
    ...(m.replyTo ? [`Reply-To: ${esc(m.replyTo)}`] : []),
    ...(m.attachments !== undefined && m.attachments.length > 0 ? [`Attachments: ${esc(m.attachments.map(a => a.filename).join(', '))}`] : []),
  ]
  const meta = `${metaParts.join(' · ')} · ${esc(m.sentAt)}`
  let body: string
  if (m.html) {
    body = `<iframe sandbox="" srcdoc="${escAttr(m.html)}" title="${escAttr(m.subject)}"></iframe>`
      + (m.text !== undefined ? `<details><summary>Plain text</summary><pre>${esc(m.text)}</pre></details>` : '')
  }
  else {
    body = `<pre>${esc(m.text ?? '')}</pre>`
  }
  return `<article><h2>${esc(m.subject)}</h2><p class="meta">${meta}</p>${body}</article>`
}

function renderPreviewArticle(p: RenderedMailPreview): string {
  const propsMeta = p.props !== undefined ? ` · Props: ${esc(JSON.stringify(p.props))}` : ''
  const meta = `Template: ${esc(p.name)} · Subject: ${esc(p.subject)}${propsMeta}`
  if (p.error !== undefined)
    return `<article><h2>${esc(p.name)}</h2><p class="meta">${meta}</p><p class="error">${esc(p.error)}</p></article>`

  const frame = p.html !== undefined
    ? `<iframe sandbox="" srcdoc="${escAttr(p.html)}" title="${escAttr(p.name)}"></iframe>`
    : ''
  const textBlock = p.text !== undefined
    ? `<details open><summary>Plain text</summary><pre>${esc(p.text)}</pre></details>`
    : ''
  return `<article><h2>${esc(p.name)}</h2><p class="meta">${meta}</p>${frame}${textBlock}</article>`
}

export function renderOutboxHtml(outbox: readonly SentMail[], previews: readonly RenderedMailPreview[]): string {
  const sentRows = outbox.map(renderSentArticle).join('')
  const previewSection = previews.length > 0
    ? `<section><h2 class="section-title">Templates / Previews (${previews.length})</h2>${previews.map(renderPreviewArticle).join('')}</section>`
    : ''
  const sentSection = `<section><h2 class="section-title">Sent Messages (${outbox.length})</h2>${sentRows || '<p class="empty">No messages sent yet.</p>'}</section>`

  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Prunelle Mail Outbox (${outbox.length})</title><style>${MAIL_OUTBOX_CSS}</style></head><body><h1>Mail Outbox (${outbox.length})</h1>${previewSection}${sentSection}</body></html>`
}
