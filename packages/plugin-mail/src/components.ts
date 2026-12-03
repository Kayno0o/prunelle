// Email-safe JSX/TSX components with table layouts, inline styles, Outlook MSO VML fallbacks, and dark-mode CSS.
// Built with `raw`/`esc`/`escAttr` from `prunelle/server` so they render identically both in compiled Prunelle routes and direct Bun execution.

import type { Html, PrunelleChild } from 'prunelle/jsx-runtime'
import { AsyncLocalStorage } from 'node:async_hooks'
import { esc, escAttr, raw, safeRedirect } from 'prunelle/server'

export type TextAlign = 'left' | 'center' | 'right'

export interface EmailProps {
  /** Document language attribute (default: `lang` from `prunelle.config.ts`, else `'en'`). */
  lang?: string | undefined
  /** Optional `<title>` inside `<head>`. */
  title?: string | undefined
  /** Hidden inbox preheader text (excluded from auto-derived plain text). */
  preview?: string | undefined
  /** Outer email canvas background color (default `'#f4f4f5'`). */
  backgroundColor?: string | undefined
  /** Inner card background color (default `'#ffffff'`). */
  containerBackgroundColor?: string | undefined
  /** Max container width in pixels (default `600`). */
  width?: number | undefined
  children?: PrunelleChild | undefined
}

export interface SectionProps {
  padding?: string | undefined
  backgroundColor?: string | undefined
  align?: TextAlign | undefined
  style?: string | undefined
  children?: PrunelleChild | undefined
}

export interface HeadingProps {
  as?: 'h1' | 'h2' | 'h3' | undefined
  align?: TextAlign | undefined
  style?: string | undefined
  children?: PrunelleChild | undefined
}

export interface TextProps {
  align?: TextAlign | undefined
  muted?: boolean | undefined
  style?: string | undefined
  children?: PrunelleChild | undefined
}

export interface ButtonProps {
  href: string
  backgroundColor?: string | undefined
  color?: string | undefined
  borderRadius?: number | undefined
  align?: TextAlign | undefined
  style?: string | undefined
  children?: PrunelleChild | undefined
}

export interface DividerProps {
  color?: string | undefined
  margin?: string | undefined
  style?: string | undefined
}

export interface FooterProps {
  align?: TextAlign | undefined
  style?: string | undefined
  children?: PrunelleChild | undefined
}

export interface LinkProps {
  href: string
  color?: string | undefined
  style?: string | undefined
  children?: PrunelleChild | undefined
}

const SAFE_URL_SCHEME_RE = /^(?:https?:|mailto:|tel:)/i
const HAS_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i
const CONTROL_OR_BACKSLASH_RE = /[\u0000-\u001F\u007F\\]/

const EMAIL_HEAD_CSS = [
  ':root{color-scheme:light dark;supported-color-schemes:light dark;}',
  'body{margin:0;padding:0;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;}',
  'table,td{border-collapse:collapse;mso-table-lspace:0pt;mso-table-rspace:0pt;}',
  'img{border:0;height:auto;line-height:100%;outline:none;text-decoration:none;}',
  '@media (prefers-color-scheme: dark){',
  '.pru-email-bg{background-color:#09090b!important;color:#f4f4f5!important;}',
  '.pru-email-card{background-color:#18181b!important;border-color:#27272a!important;}',
  '.pru-email-heading,.pru-email-text{color:#f4f4f5!important;}',
  '.pru-email-muted{color:#a1a1aa!important;}',
  '.pru-email-divider{border-top-color:#27272a!important;}',
  '.pru-email-link{color:#60a5fa!important;}',
  '.pru-email-btn{background-color:#f4f4f5!important;color:#09090b!important;}',
  '}',
  '[data-ogsc] .pru-email-bg{background-color:#09090b!important;color:#f4f4f5!important;}',
  '[data-ogsc] .pru-email-card{background-color:#18181b!important;border-color:#27272a!important;}',
  '[data-ogsc] .pru-email-heading,[data-ogsc] .pru-email-text{color:#f4f4f5!important;}',
  '[data-ogsc] .pru-email-muted{color:#a1a1aa!important;}',
  '[data-ogsc] .pru-email-link{color:#60a5fa!important;}',
  '@media only screen and (max-width:620px){.pru-email-pad{padding:24px 16px!important;}}',
].join('')

const HEADING_STYLES: Readonly<Record<'h1' | 'h2' | 'h3', string>> = {
  h1: 'margin:0 0 16px;font-size:24px;line-height:1.3;font-weight:700;color:#18181b;',
  h2: 'margin:0 0 12px;font-size:20px;line-height:1.35;font-weight:700;color:#18181b;',
  h3: 'margin:0 0 8px;font-size:16px;line-height:1.4;font-weight:600;color:#18181b;',
}

const PREVIEW_SPACER = '&zwnj;&nbsp;'.repeat(24)

function safeEmailUrl(href: string, component: string): string {
  const trimmed = href.trim()
  // A browser drops a tab or newline from a URL, so `java\tscript:` is `javascript:` and `/\t/host` is `//host`: no control character or backslash is let through, and a path goes through the same check as a redirect.
  const unsafe = CONTROL_OR_BACKSLASH_RE.test(trimmed)
    || (trimmed.startsWith('/') ? safeRedirect(trimmed, '') !== trimmed : HAS_SCHEME_RE.test(trimmed) && !SAFE_URL_SCHEME_RE.test(trimmed))
  if (unsafe)
    throw new RangeError(`@prunellejs/mail: <${component}> refused unsafe URL "${href}"`)
  return trimmed
}

function appendExtraStyle(base: string, extra?: string): string {
  if (!extra)
    return base
  const normalized = extra.trim()
  if (normalized.length === 0)
    return base
  return base.endsWith(';') ? `${base}${normalized}` : `${base};${normalized}`
}

const TAG_RE = /<[^>]*>/g
const ENTITY_RE = /&#?\w+;/g

// Characters a reader sees in escaped HTML: tags dropped, each entity one character.
function visibleLength(html: string): number {
  return html.replace(TAG_RE, '').replace(ENTITY_RE, '_').length
}

function safeAlign(align?: TextAlign): TextAlign {
  return align === 'center' || align === 'right' ? align : 'left'
}

const mailLangStorage = new AsyncLocalStorage<string | undefined>()
// Marks `<Email>` outputs whose `lang` defaulted to `'en'` so `mail.send()` / `renderMail(..., { lang })` can still apply the mailer's language to eagerly evaluated JSX.
const implicitDefaultLangEmails = new WeakSet<object>()

export function withMailLang<T>(lang: string | undefined, fn: () => T): T {
  return mailLangStorage.run(lang, fn)
}

export function hasImplicitDefaultLang(node: unknown): boolean {
  return typeof node === 'object' && node !== null && implicitDefaultLangEmails.has(node)
}

/** Root HTML email document with Outlook MSO namespaces/DPI settings, dark-mode meta + CSS, and centered 600px table container. */
export function Email(props: EmailProps = {}): Html {
  const ambientLang = mailLangStorage.getStore()
  const lang = props.lang ?? ambientLang ?? 'en'
  const bg = props.backgroundColor ?? '#f4f4f5'
  const cardBg = props.containerBackgroundColor ?? '#ffffff'
  const width = props.width ?? 600
  const titleTag = props.title !== undefined ? `<title>${esc(props.title)}</title>` : ''
  const previewBlock = props.preview !== undefined
    ? `<div data-pru-preview style="display:none;overflow:hidden;line-height:1px;opacity:0;max-height:0;max-width:0;font-size:1px;">${esc(props.preview)}${PREVIEW_SPACER}</div>`
    : ''

  const result = raw(
    `<!DOCTYPE html>`
    + `<html lang="${escAttr(lang)}" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">`
    + `<head>`
    + `<meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta http-equiv="X-UA-Compatible" content="IE=edge">`
    + `<meta name="x-apple-disable-message-reformatting">`
    + `<meta name="color-scheme" content="light dark">`
    + `<meta name="supported-color-schemes" content="light dark">`
    + titleTag
    + `<!--[if gte mso 9]><xml><o:OfficeDocumentSettings><o:AllowPNG/><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml><![endif]-->`
    + `<style>${EMAIL_HEAD_CSS}</style>`
    + `</head>`
    + `<body class="pru-email-bg" style="margin:0;padding:0;background-color:${escAttr(bg)};color:#18181b;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;">`
    + previewBlock
    + `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" class="pru-email-bg" style="background-color:${escAttr(bg)};width:100%;margin:0;padding:24px 0;">`
    + `<tr><td align="center" style="padding:0 12px;">`
    + `<!--[if mso]><table role="presentation" align="center" border="0" cellspacing="0" cellpadding="0" width="${width}"><tr><td width="${width}"><![endif]-->`
    + `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" class="pru-email-card" style="max-width:${width}px;width:100%;margin:0 auto;background-color:${escAttr(cardBg)};border-radius:8px;border:1px solid #e4e4e7;overflow:hidden;">`
    + `<tr><td class="pru-email-pad" style="padding:32px 28px;">${esc(props.children)}</td></tr>`
    + `</table>`
    + `<!--[if mso]></td></tr></table><![endif]-->`
    + `</td></tr></table>`
    + `</body></html>`,
  )
  if (props.lang === undefined && ambientLang === undefined)
    implicitDefaultLangEmails.add(result as unknown as object)
  return result
}

/** Table-based email layout section with inline padding and optional background color. */
export function Section(props: SectionProps = {}): Html {
  const align = safeAlign(props.align)
  let tdStyle = `padding:${props.padding ?? '8px 0'};`
  if (props.backgroundColor !== undefined)
    tdStyle += `background-color:${props.backgroundColor};`
  tdStyle = appendExtraStyle(tdStyle, props.style)

  return raw(
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%;">`
    + `<tr><td align="${align}" style="${escAttr(tdStyle)}">${esc(props.children)}</td></tr>`
    + `</table>`,
  )
}

/** Email-safe heading (`h1`–`h3`) with inline typography and dark-mode class. */
export function Heading(props: HeadingProps = {}): Html {
  const tag = props.as === 'h2' || props.as === 'h3' ? props.as : 'h1'
  let style = HEADING_STYLES[tag]
  if (props.align !== undefined)
    style += `text-align:${safeAlign(props.align)};`
  style = appendExtraStyle(style, props.style)
  return raw(`<${tag} class="pru-email-heading" style="${escAttr(style)}">${esc(props.children)}</${tag}>`)
}

/** Email-safe paragraph with readable line height, inline styles, and optional muted tone. */
export function Text(props: TextProps = {}): Html {
  const cls = props.muted ? 'pru-email-muted' : 'pru-email-text'
  const color = props.muted ? '#71717a' : '#27272a'
  let style = `margin:0 0 16px;font-size:15px;line-height:1.6;color:${color};`
  if (props.align !== undefined)
    style += `text-align:${safeAlign(props.align)};`
  style = appendExtraStyle(style, props.style)
  return raw(`<p class="${cls}" style="${escAttr(style)}">${esc(props.children)}</p>`)
}

/** Bulletproof Outlook VML + dark-mode CTA button. */
export function Button(props: ButtonProps): Html {
  const href = safeEmailUrl(props.href, 'Button')
  const bg = props.backgroundColor ?? '#18181b'
  const color = props.color ?? '#ffffff'
  const radius = props.borderRadius ?? 6
  const align = safeAlign(props.align)
  const arcsize = Math.min(50, Math.max(0, Math.round((radius / 44) * 100)))
  const label = esc(props.children)
  // VML cannot size to its text: about 8.5px per character of 15px semibold, plus the 24px side padding.
  const vmlWidth = Math.max(120, Math.round(visibleLength(label) * 8.5) + 48)
  const linkStyle = appendExtraStyle(
    `display:inline-block;padding:12px 24px;background-color:${bg};color:${color};font-size:15px;font-weight:600;line-height:1.2;text-decoration:none;border-radius:${radius}px;mso-hide:all;`,
    props.style,
  )

  return raw(
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%;margin:20px 0;">`
    + `<tr><td align="${align}">`
    + `<!--[if mso]><v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word" href="${escAttr(href)}" style="height:44px;v-text-anchor:middle;width:${vmlWidth}px;" arcsize="${arcsize}%" stroke="f" fillcolor="${escAttr(bg)}"><w:anchorlock/><center style="color:${escAttr(color)};font-family:sans-serif;font-size:15px;font-weight:600;">${label}</center></v:roundrect><![endif]-->`
    + `<!--[if !mso]><!--><a href="${escAttr(href)}" class="pru-email-btn" style="${escAttr(linkStyle)}">${label}</a><!--<![endif]-->`
    + `</td></tr></table>`,
  )
}

/** Horizontal rule styled for email clients and dark mode. */
export function Divider(props: DividerProps = {}): Html {
  const color = props.color ?? '#e4e4e7'
  const margin = props.margin ?? '24px 0'
  const style = appendExtraStyle(`border:0;border-top:1px solid ${color};margin:${margin};`, props.style)
  return raw(`<hr class="pru-email-divider" style="${escAttr(style)}">`)
}

/** Muted footer section separated by a top border. */
export function Footer(props: FooterProps = {}): Html {
  const align = safeAlign(props.align)
  const tdStyle = appendExtraStyle(
    'padding-top:16px;font-size:12px;line-height:1.5;color:#71717a;',
    props.style,
  )
  return raw(
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" class="pru-email-divider" style="width:100%;margin-top:24px;border-top:1px solid #e4e4e7;">`
    + `<tr><td align="${align}" class="pru-email-muted" style="${escAttr(tdStyle)}">${esc(props.children)}</td></tr>`
    + `</table>`,
  )
}

/** Styled inline hyperlink for email bodies. */
export function Link(props: LinkProps): Html {
  const href = safeEmailUrl(props.href, 'Link')
  const color = props.color ?? '#2563eb'
  const style = appendExtraStyle(`color:${color};text-decoration:underline;`, props.style)
  return raw(`<a href="${escAttr(href)}" class="pru-email-link" style="${escAttr(style)}">${esc(props.children)}</a>`)
}
