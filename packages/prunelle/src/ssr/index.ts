// Prunelle SSR runtime: flat string concatenation with fast-path escaping and zero-overhead islands.

import type { Html, HydrateStrategy, PrunelleChild } from '../jsx-runtime'
import type { ServerAction } from '../server/action'
import type { FieldConstraint } from '../server/form-schema'
import { isBlockedAttr, isStringBoolAttr, isUnsafeUrlAttr } from '../attrs'
import { renderOnServer } from '../reactivity/index'
import { renderProtectFields } from '../server/action-protect'
import { extractFormSchema, lookupFieldConstraint } from '../server/form-schema'
import { styleText } from '../style'
import { assertRenderable } from '../unrenderable'
import type { RenderContext } from './context'
import { currentFormFields, currentRenderContext, ensureRenderedIslands, lookupFormAction, needsIslandScope, PRUNELLE_STREAM_SCRIPT, renderIsland, runWithFormFields } from './context'
import { serializeIslandProps } from './island-props'
import { withKeepScroll } from './navigation'
export { ssrCatch, ssrStyleBlock } from './context'
export { ssrRegion } from './region'

export const PRUNELLE_ISLAND_STYLE = 'pru-island,pru-slot{display:contents}'
export const PRUNELLE_SUSPENSE_STYLE = 'pru-s{display:contents}'

export const RAW_HTML = Symbol.for('pru.html')

export function isRawHtml(value: unknown): value is Html {
  return typeof value === 'object' && value !== null && (value as Record<symbol, unknown>)[RAW_HTML] === true && '__html' in value
}

const escapeHtml = Bun.escapeHTML
/** Fast HTML escaper for values statically proven to be strings by the compiler. */
export const escStr: (value: string) => string = escapeHtml

/** JIT-inlined HTML text-node escaper: only `<` and `&` need escaping in text content, avoiding FFI overhead on short clean strings. */
export function escText(value: string): string {
  const len = value.length
  if (len === 0)
    return ''
  if (len > 20)
    return escapeHtml(value)
  for (let i = 0; i < len; i++) {
    const c = value.charCodeAt(i)
    if (c <= 60 && (c === 60 || c === 38))
      return escapeHtml(value)
  }
  return value
}

export function esc(value: unknown): string {
  if (typeof value === 'string')
    return escapeHtml(value)
  if (typeof value === 'number')
    return String(value)
  if (value == null || typeof value === 'boolean')
    return ''
  if (isRawHtml(value))
    return value.__html
  if (Array.isArray(value)) {
    let out = ''
    for (let i = 0; i < value.length; i++)
      out += esc(value[i])
    return out
  }
  assertRenderable(value, 'text')
  return escapeHtml(String(value))
}

export function ssrRaw(value: unknown): string {
  if (value == null || value === false)
    return ''
  if (isRawHtml(value))
    return String(value.__html)
  if (typeof value === 'object' && '__html' in value)
    throw new TypeError(UNBRANDED_INNER_HTML)
  return String(value)
}

/** React's `{ __html }` shape reaching innerHTML unbranded: prunelle would print `[object Object]`. */
const UNBRANDED_INNER_HTML = 'prunelle: innerHTML takes the HTML string, got a { __html } object; pass the string, or raw(html) for a value typed Html.'

const CLOSE_STYLE_RE = /<\/(style)/gi
const SCRIPT_UNSAFE_RE = /<(\/script|script|!--)/gi

/** Emits raw text inside `<style>` or `<script>` without HTML entity escaping, neutralizing dangerous script/style sequences. */
export function ssrRawText(tag: 'style' | 'script', value: unknown): string {
  if (value == null || typeof value === 'boolean')
    return ''
  if (Array.isArray(value)) {
    let out = ''
    for (let i = 0; i < value.length; i++)
      out += ssrRawText(tag, value[i])
    return out
  }
  const str = isRawHtml(value) ? String(value.__html) : String(value)
  if (tag === 'script') {
    return str.replace(SCRIPT_UNSAFE_RE, (_, body: string) =>
      body.charCodeAt(0) === 47 ? `<\\${body}` : `\\u003c${body}`)
  }
  return str.replace(CLOSE_STYLE_RE, '<\\/$1')
}

export function escAttr(value: unknown): string {
  return escapeHtml(typeof value === 'string' ? value : String(value))
}

// What XML 1.0 forbids in a document: C0 controls but tab, LF and CR, U+FFFE, U+FFFF and lone surrogates.
const XML_FORBIDDEN_RE = /[\0-\x08\v\f\x0E-\x1F\uFFFE\uFFFF\uD800-\uDFFF]/gu
const XML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&apos;' }
const XML_SPECIAL_RE = /[&<>"']/g

/** Text for an XML document (a feed, a sitemap): escaped, and stripped of the characters that would make the whole file invalid. */
export function escXml(value: unknown): string {
  return String(value).replace(XML_FORBIDDEN_RE, '').replace(XML_SPECIAL_RE, c => XML_ESCAPES[c]!)
}

// `<`, then the two line separators, built from their code points so the source shows no invisible character.
const LINE_SEP = String.fromCharCode(0x2028)
const PARA_SEP = String.fromCharCode(0x2029)
const SCRIPT_JSON_RE = new RegExp(`[<${LINE_SEP}${PARA_SEP}]`, 'g')

/** JSON text made safe inside a `<script>` element: `<` can no longer close it or open a comment, and U+2028 and U+2029 cannot end a line of script. */
export function escJson(json: string): string {
  if (json.indexOf('<') === -1 && json.indexOf(LINE_SEP) === -1 && json.indexOf(PARA_SEP) === -1)
    return json
  return json.replace(SCRIPT_JSON_RE, c => (c === '<' ? '\\u003c' : c === LINE_SEP ? '\\u2028' : '\\u2029'))
}

export function raw(html: string): Html {
  return { __html: html, [RAW_HTML]: true } as unknown as Html
}

/** Component dynamic children wrapper: empty string becomes `null` so `{children && <div class="wrap">{children}</div>}` matches DOM falsiness (#575). */
export function ssrRawChild(html: string): Html | null {
  return html === '' ? null : raw(html)
}

/** HTML strips one leading newline after `<textarea>` and `<pre>`; double it so the parsed text keeps it. */
export function ssrLeadNl(html: string): string {
  return html.startsWith('\n') || html.startsWith('\r') ? `\n${html}` : html
}

/** Fast serializer for compiler-validated `class` and `value` attributes (booleans omitted, no regex/URL checks). */
export function ssrStrAttr(name: string, value: unknown): string {
  if (value == null || typeof value === 'boolean')
    return ''
  if (typeof value === 'string')
    return ` ${name}="${escapeHtml(value)}"`
  if (typeof value === 'number')
    return ` ${name}="${value}"`
  assertRenderable(value, name)
  return ` ${name}="${escapeHtml(String(value))}"`
}

/** Fast serializer for compiler-validated plain attributes (non-URL, non-blocked, non-string-bool, non-special-bool). */
export function ssrSafeAttr(name: string, value: unknown): string {
  if (value == null || value === false)
    return ''
  if (value === true)
    return ` ${name}`
  if (typeof value === 'string')
    return ` ${name}="${escapeHtml(value)}"`
  if (typeof value === 'number')
    return ` ${name}="${value}"`
  assertRenderable(value, name)
  return ` ${name}="${escapeHtml(String(value))}"`
}

export function ssrAttr(name: string, value: unknown, tag?: string): string {
  if (value == null || isBlockedAttr(name) || name === 'indeterminate')
    return ''
  if (name === 'checked' || name === 'selected' || name === 'muted') {
    assertRenderable(value, name)
    return value ? ` ${name}` : ''
  }
  if ((name === 'value' || name === 'class') && typeof value === 'boolean')
    return ''
  if (typeof value === 'boolean') {
    if (isStringBoolAttr(name))
      return ` ${name}="${value ? 'true' : 'false'}"`
    return value ? ` ${name}` : ''
  }
  if (isUnsafeUrlAttr(name, value, tag)) {
    if (process.env.NODE_ENV !== 'production')
      console.warn(`prunelle: dropped unsafe URL on <${tag ?? 'element'} ${name}>.`)
    return ''
  }
  assertRenderable(value, name)
  return ` ${name}="${escAttr(value)}"`
}

export function ssrStyle(value: unknown): string {
  if (value == null || value === false)
    return ''
  if (typeof value === 'string')
    return ` style="${escAttr(value)}"`
  if (typeof value === 'object') {
    const out = styleText(value as Record<string, unknown>)
    return out === '' ? '' : ` style="${escAttr(out)}"`
  }
  return ''
}

const SPREAD_DANGEROUS_HTML = 'prunelle: dangerouslySetInnerHTML in a spread: write innerHTML={html} on the element.'
const SPREAD_EVENT_RE = /^on[A-Z]/

// A handler or a ref reaching an element through a spread the compiler could not follow (#500): outside an island the server renders the element as HTML, so it would never run.
function spreadHandlerOutsideIsland(key: string, tag = 'element'): string {
  const what = key === 'ref' ? 'a ref' : `event handler "${key}"`
  return `prunelle: <${tag}> received ${what} through a spread outside any island, so the server renders it as HTML and the ${key === 'ref' ? 'ref' : 'handler'} never runs. Write it on <${tag}> by name in the component's JSX, which makes the component an island, or render the component from an island.`
}

export function ssrSpread(props: Record<string, unknown> | null | undefined, tag?: string, skip?: ReadonlySet<string>): string {
  if (props == null || typeof props !== 'object')
    return ''
  let out = ''
  let formPresent = 0
  const trackForm = (tag === 'input' || tag === 'select' || tag === 'textarea') && currentFormFields() !== undefined
  for (const [rawKey, value] of Object.entries(props)) {
    if (skip !== undefined && skip.has(rawKey))
      continue
    if (typeof value === 'function' && (rawKey === 'ref' || SPREAD_EVENT_RE.test(rawKey)) && !rendersInIsland())
      throw new TypeError(spreadHandlerOutsideIsland(rawKey, tag))
    if (rawKey === 'key' || rawKey === 'ref' || rawKey === '$hydrate' || rawKey === 'children')
      continue
    if (rawKey === 'dangerouslySetInnerHTML')
      throw new TypeError(SPREAD_DANGEROUS_HTML)
    const name = rawKey === 'className' ? 'class' : rawKey === 'htmlFor' ? 'for' : rawKey
    if ((tag === 'textarea' || tag === 'select') && name === 'value')
      continue
    if (trackForm && value !== undefined) {
      const bit = FORM_ATTR_BITS[name.toLowerCase()]
      if (bit !== undefined)
        formPresent |= bit
    }
    out += name === 'style' ? ssrStyle(value) : ssrAttr(name, value, tag)
  }
  if (trackForm && typeof props.name === 'string')
    out += ssrFormAttrs(tag, props.name, formPresent, props.type)
  return out
}

const FORM_ATTR_BITS: Record<string, number> = {
  type: 1,
  required: 2,
  minlength: 4,
  maxlength: 8,
  min: 16,
  max: 32,
  step: 64,
  pattern: 128,
}
const TEXT_INPUT_TYPES = new Set(['text', 'search', 'url', 'tel', 'email', 'password'])
const NON_REQUIRED_INPUT_TYPES = new Set(['hidden', 'submit', 'button', 'reset', 'image'])

function resolveActionForForm(action: unknown): ServerAction<unknown, unknown> | undefined {
  if (typeof action === 'function' && (action as { __pruAction?: boolean }).__pruAction === true)
    return action as ServerAction<unknown, unknown>
  if (typeof action === 'string') {
    const found = lookupFormAction(action)
    if (typeof found === 'function' && (found as { __pruAction?: boolean }).__pruAction === true)
      return found as ServerAction<unknown, unknown>
  }
  return undefined
}

function formFieldsOf(act: ServerAction<unknown, unknown>): ReadonlyMap<string, FieldConstraint> | undefined {
  if (act.schema === undefined)
    return undefined
  const extracted = extractFormSchema(act.schema)
  return extracted.ok && extracted.fields.size > 0 ? extracted.fields : undefined
}

/** Wraps an action-bound `<form>` render during SSR: injects schema constraints for child fields and appends honeypot / signed timestamp inputs. */
export function ssrForm(action: unknown, render: (action: unknown) => string): string {
  const act = resolveActionForForm(action)
  if (act === undefined)
    return `${render(action)}</form>`
  const hidden = renderProtectFields(act.protect, act.url)
  const fields = formFieldsOf(act)
  const body = fields !== undefined ? runWithFormFields(fields, () => render(action)) : render(action)
  return `${body}${hidden}</form>`
}

/** Async variant of `ssrForm` for action-bound `<form>` elements containing `await`. */
export async function ssrFormAsync(action: unknown, render: (action: unknown) => Promise<string>): Promise<string> {
  const act = resolveActionForForm(action)
  if (act === undefined)
    return `${await render(action)}</form>`
  const hidden = renderProtectFields(act.protect, act.url)
  const fields = formFieldsOf(act)
  const body = fields !== undefined ? await runWithFormFields(fields, () => render(action)) : await render(action)
  return `${body}${hidden}</form>`
}

/** Emits schema-derived HTML5 constraint attributes on `<input>`, `<select>`, and `<textarea>` inside an action-bound `<form>`. */
export function ssrFormAttrs(tag: 'input' | 'select' | 'textarea', name: unknown, present: number, inputType?: unknown): string {
  const fields = currentFormFields()
  if (fields === undefined || typeof name !== 'string' || name === '')
    return ''
  const c = lookupFieldConstraint(fields, name)
  if (c === undefined)
    return ''

  let out = ''
  const explicitType = typeof inputType === 'string' ? inputType.toLowerCase() : undefined
  let effectiveType: string | undefined
  if (tag === 'input') {
    if (explicitType === undefined && (present & 1) === 0 && c.type !== undefined) {
      out += ` type="${c.type}"`
      effectiveType = c.type
    }
    else {
      effectiveType = explicitType ?? 'text'
    }
  }

  const skipRequired = tag === 'input' && (
    NON_REQUIRED_INPUT_TYPES.has(effectiveType!)
    || (effectiveType === 'checkbox' && c.isArray === true)
  )
  if (c.required === true && (present & 2) === 0 && !skipRequired)
    out += ' required'

  const supportsLength = tag === 'textarea' || (tag === 'input' && TEXT_INPUT_TYPES.has(effectiveType!))
  if (supportsLength) {
    if (c.minLength !== undefined && (present & 4) === 0)
      out += ` minlength="${c.minLength}"`
    if (c.maxLength !== undefined && (present & 8) === 0)
      out += ` maxlength="${c.maxLength}"`
  }

  if (tag === 'input') {
    if (effectiveType === 'number' || effectiveType === 'range') {
      if (c.min !== undefined && (present & 16) === 0)
        out += ` min="${c.min}"`
      if (c.max !== undefined && (present & 32) === 0)
        out += ` max="${c.max}"`
      if (c.step !== undefined && (present & 64) === 0)
        out += ` step="${c.step}"`
    }
    if (TEXT_INPUT_TYPES.has(effectiveType!) && c.pattern !== undefined && (present & 128) === 0)
      out += ` pattern="${escAttr(c.pattern)}"`
  }

  return out
}

/** Normalizes an array, readonly tuple, or iterable for inline SSR loops while preserving element type `T`. */
export function ssrList<T>(items: readonly T[] | Iterable<T> | null | undefined | false): readonly T[] | null {
  if (!items)
    return null
  return Array.isArray(items) ? items : Array.from(items)
}

export function ssrLoop<T>(items: Iterable<T> | null | undefined | false, render: (item: T, index: number, array: readonly T[]) => string): string {
  if (!items)
    return ''
  const list: readonly T[] = Array.isArray(items) ? items : [...items]
  // Joined once, like the loops the compiler writes inline: `+=` would leave a rope node per row for the garbage collector.
  const out: string[] = []
  for (let i = 0; i < list.length; i++)
    out.push(render(list[i] as T, i, list))
  return out.join('')
}

/** Invokes a zero-prop JSX component while preserving TypeScript compatibility with both `() => R` and `(props: { ...optional }) => R` signatures. */
export function ssrCall<R>(fn: () => R): R
export function ssrCall<R>(fn: (props: Record<string, never>) => R): R
export function ssrCall<R>(fn: (props: Record<string, never>) => R): R {
  return fn({})
}

export function ssrChild(value: PrunelleChild): string {
  if (typeof value === 'string')
    return escapeHtml(value)
  if (typeof value === 'number')
    return String(value)
  if (value == null || typeof value === 'boolean')
    return ''
  if (isRawHtml(value))
    return value.__html
  if (Array.isArray(value)) {
    let out = ''
    for (let i = 0; i < value.length; i++)
      out += ssrChild(value[i])
    return out
  }
  assertRenderable(value, 'text')
  return escapeHtml(String(value))
}

let fallbackIslandDepth = 0

const rendersInIsland = (ctx = currentRenderContext()): boolean => (ctx !== undefined ? ctx.islandDepth : fallbackIslandDepth) > 0

function recordIslandOn(ctx: RenderContext, chunk: string, hydrate?: HydrateStrategy): void {
  ctx.hasIslands = true
  if (ctx.skipIslandMap)
    return
  const map = ensureRenderedIslands(ctx)
  const eager = hydrate === undefined || hydrate === 'load'
  if (eager)
    map.set(chunk, true)
  else if (!map.has(chunk))
    map.set(chunk, false)
}

export function recordRenderedIsland(chunk: string, hydrate?: HydrateStrategy): void {
  const ctx = currentRenderContext()
  if (ctx !== undefined)
    recordIslandOn(ctx, chunk, hydrate)
}

function runInIsland(ctx: RenderContext | undefined, render: () => string, chunk?: string, hydrate?: HydrateStrategy, name = 'island'): string {
  if (ctx !== undefined) {
    if (chunk !== undefined && ctx.islandDepth === 0)
      recordIslandOn(ctx, chunk, hydrate)
    ctx.islandDepth++
    try {
      const fn = ctx.islandDepth === 1 && needsIslandScope(ctx) ? () => renderIsland(ctx, name, render) : render
      return renderOnServer(fn, ctx.seeds, ctx)
    }
    finally {
      ctx.islandDepth--
    }
  }
  fallbackIslandDepth++
  try {
    return renderOnServer(render)
  }
  finally {
    fallbackIslandDepth--
  }
}

export function ssrInIsland(render: () => string, chunk?: string, hydrate?: HydrateStrategy, name = 'island'): string {
  return runInIsland(currentRenderContext(), render, chunk, hydrate, name)
}


/** Lazily evaluates non-async component children on first read inside the component's dynamic context, memoizing the result. */
export function ssrChildProp<P extends Record<string, unknown>>(props: P, fn: () => Html | null): P {
  let cached: Html | null | undefined
  let evaluated = false
  return Object.defineProperty(props, 'children', {
    enumerable: true,
    configurable: true,
    get() {
      if (!evaluated) {
        evaluated = true
        const res = fn()
        cached = isRawHtml(res) && res.__html === '' ? null : res
      }
      return cached
    },
  })
}

export interface TrackedSlot {
  prop: Html
  html: string
  used: boolean
}

/** Wraps server-rendered island children in `<pru-slot>` and tracks whether the island emitted them during SSR. */
export function ssrSlot(html: string): TrackedSlot {
  const slot: TrackedSlot = {
    html,
    used: false,
    prop: null as unknown as Html,
  }
  slot.prop = Object.defineProperty(
    { [RAW_HTML]: true },
    '__html',
    {
      enumerable: true,
      get() {
        slot.used = true
        return `<pru-slot>${html}</pru-slot>`
      },
    },
  ) as unknown as Html
  return slot
}

const ISLAND_PREFIXES = Array.from({ length: 16 }, (_, i) => `i${i}-`)

function formatIslandOutput(
  ctx: ReturnType<typeof currentRenderContext>,
  openTag: string,
  propsScript: string,
  render: (() => string) | undefined,
  hydrate: HydrateStrategy | undefined,
  name: string | undefined,
  slot: TrackedSlot | undefined,
): string {
  let idAttr = ''
  let inner = ''
  if (render !== undefined && hydrate !== 'client') {
    if (ctx !== undefined) {
      const prevPrefix = ctx.idPrefix
      const prevSeq = ctx.idSeq
      const seq = ctx.islandSeq++
      const islandPrefix = ctx.idScope === '' && seq < ISLAND_PREFIXES.length ? ISLAND_PREFIXES[seq]! : `i${ctx.idScope}${seq}-`
      ctx.idPrefix = islandPrefix
      ctx.idSeq = 0
      try {
        inner = runInIsland(ctx, render, undefined, undefined, name)
        if (ctx.idSeq > 0)
          idAttr = ` i="${islandPrefix}"`
        // The module state this island wrote, for the browser to start from as the server rendered it.
        if (ctx.seeds?.out !== undefined)
          idAttr += ` s="${escAttr(JSON.stringify(ctx.seeds.out))}"`
      }
      finally {
        ctx.idPrefix = prevPrefix
        ctx.idSeq = prevSeq
      }
    }
    else {
      inner = runInIsland(undefined, render, undefined, undefined, name)
    }
  }
  const tag = idAttr === '' ? openTag : `${openTag.slice(0, -1)}${idAttr}>`
  if (slot !== undefined && !slot.used && slot.html !== '')
    return `${tag}${inner}<template data-pru-slot>${slot.html}</template>${propsScript}</pru-island>`
  return propsScript === '' ? `${tag}${inner}</pru-island>` : `${tag}${inner}${propsScript}</pru-island>`
}

export function ssrIslandStatic(
  chunk: string,
  openTag: string,
  render: (() => string) | undefined,
  hydrate?: HydrateStrategy,
  name?: string,
  slot?: TrackedSlot,
): string {
  const ctx = currentRenderContext()
  if (rendersInIsland(ctx))
    return render !== undefined ? render() : ''

  if (ctx !== undefined)
    recordIslandOn(ctx, chunk, hydrate)

  return formatIslandOutput(ctx, openTag, '', render, hydrate, name, slot)
}


const SCRIPT_PROPS_THRESHOLD = 512

export function ssrIsland(
  chunk: string,
  render: () => string,
  props: Record<string, unknown>,
  hydrate?: HydrateStrategy,
  scriptProps = false,
  name?: string,
  slot?: TrackedSlot,
): string {
  const ctx = currentRenderContext()
  if (rendersInIsland(ctx))
    return render()

  if (ctx !== undefined)
    recordIslandOn(ctx, chunk, hydrate)

  let propsAttr = ''
  let propsScript = ''
  let hasProps = false
  for (const _ in props) {
    if (Object.hasOwn(props, _)) {
      hasProps = true
      break
    }
  }
  if (hasProps) {
    const json = serializeIslandProps(props)
    if (ctx !== undefined && json.includes('"__k":'))
      ctx.revives = true
    if (scriptProps || json.length > SCRIPT_PROPS_THRESHOLD)
      propsScript = `<script type="application/json" data-pru-props>${escJson(json)}</script>`
    else
      propsAttr = ` p="${escAttr(json)}"`
  }
  const hydrateAttr = hydrate !== undefined && hydrate !== 'load'
    ? ` h="${escAttr(hydrate)}"`
    : ''

  const openTag = `<pru-island c="${escAttr(chunk)}"${propsAttr}${hydrateAttr}>`
  return formatIslandOutput(ctx, openTag, propsScript, render, hydrate, name, slot)
}

export interface DocumentOptions {
  body: string
  head?: string | undefined
  headTags?: Iterable<string> | undefined
  lang?: string | undefined
  htmlAttrs?: Record<string, string> | undefined
  runtimeScript?: string | undefined
  alwaysLoadRuntime?: boolean | undefined
  /** Set on a route that renders a `<Region>`: the core region client bundle. */
  regionScript?: string | undefined
  /** The manifest's `buildId`, stamped on the region script so a swap can tell an answer from another build. */
  buildId?: string | undefined
  preloadChunks?: Iterable<string> | undefined
  /** Script URL to the chunks it imports statically, preloaded with it: the browser then fetches them all at once. */
  chunkImports?: Readonly<Record<string, readonly string[]>> | undefined
  styles?: Iterable<string> | undefined
  hasIslands?: boolean | undefined
  hasSuspense?: boolean | undefined
  /** True when the app ships `/favicon.ico` in `public/`, so no empty `data:,` fallback icon is injected. */
  hasFavicon?: boolean | undefined
  // The head markup every page shares for the `navigation` settings: see `createNavigation`.
  navigation?: string | undefined
  /** True when build analysis proved no element in the route carries `data-pru-keep-scroll`. */
  skipKeepScroll?: boolean | undefined
  /** True when eager-only islands self-hydrate as `<script type="module">` without loading `runtime.js` (#362). */
  directIslands?: boolean | undefined
}

// A tab icon link (`icon`, `shortcut icon`); an `apple-touch-icon` alone still leaves the browser asking for /favicon.ico.
export const TAB_ICON_RE = /<link\b[^>]*\brel=["']?(?:[^"'>]*\s)?icon(?=[\s"'>])/i
// Named in a page with no icon of its own: the browser takes it as the icon and never requests /favicon.ico, which most apps answer with a 404.
export const EMPTY_ICON = '<link rel="icon" href="data:,">'

function renderDocumentScripts(options: DocumentOptions, hasCombinedIslandStyle: boolean): string {
  const { runtimeScript, alwaysLoadRuntime, regionScript, buildId, preloadChunks, chunkImports, hasIslands, hasSuspense, directIslands } = options
  const directList = directIslands === true && hasIslands && !hasSuspense && regionScript === undefined && !alwaysLoadRuntime
    ? [...preloadChunks ?? []]
    : undefined
  const useDirect = directList !== undefined && directList.length > 0
  const loadsRuntime = !useDirect && runtimeScript !== undefined && (hasIslands || alwaysLoadRuntime)
  const preloads = new Set<string>()
  const preload = (script: string, self: boolean): void => {
    if (self)
      preloads.add(script)
    for (const dep of chunkImports?.[script] ?? [])
      preloads.add(dep)
  }
  let out = ''
  if (!hasCombinedIslandStyle && (hasIslands || (regionScript !== undefined && runtimeScript !== undefined)))
    out += `<style>${PRUNELLE_ISLAND_STYLE}</style>`
  if (useDirect) {
    for (const chunk of directList)
      preload(chunk, false)
  }
  else if (hasIslands) {
    for (const chunk of preloadChunks ?? [])
      preload(chunk, true)
  }
  if (loadsRuntime)
    preload(runtimeScript, false)
  for (const href of preloads)
    out += `<link rel="modulepreload" href="${escAttr(href)}">`
  if (hasSuspense)
    out += `${hasCombinedIslandStyle ? '' : `<style>${PRUNELLE_SUSPENSE_STYLE}</style>`}<script>${PRUNELLE_STREAM_SCRIPT}</script>`
  if (useDirect) {
    for (const chunk of directList)
      out += `<script type="module" src="${escAttr(chunk)}"></script>`
  }
  else if (loadsRuntime) {
    out += `<script type="module" src="${escAttr(runtimeScript)}"></script>`
  }
  if (regionScript !== undefined) {
    const buildAttr = buildId === undefined ? '' : ` data-pru-build="${escAttr(buildId)}"`
    const runtimeAttr = !loadsRuntime && runtimeScript !== undefined ? ` data-pru-runtime="${escAttr(runtimeScript)}"` : ''
    out += `<script type="module" src="${escAttr(regionScript)}"${buildAttr}${runtimeAttr}></script>`
  }
  return out
}

export function renderDocument(options: DocumentOptions): string {
  const { body, head = '', headTags, lang = 'en', htmlAttrs, styles, hasSuspense, hasFavicon, navigation, skipKeepScroll } = options
  let headExtra = head

  if (headTags !== undefined) {
    for (const tag of headTags)
      headExtra += tag
  }

  if (!hasFavicon && !TAB_ICON_RE.test(headExtra))
    headExtra += EMPTY_ICON

  if (styles !== undefined) {
    for (const href of styles)
      headExtra += `<link rel="stylesheet" href="${escAttr(href)}">`
  }

  if (navigation !== undefined)
    headExtra += navigation

  const hasCombinedIslandStyle = headExtra.includes('pru-island,pru-slot,pru-s{display:contents}')
  headExtra += renderDocumentScripts(options, hasCombinedIslandStyle)

  let attrStr = ''
  const effectiveLang = htmlAttrs?.lang ?? lang
  attrStr += ` lang="${escAttr(effectiveLang)}"`
  if (htmlAttrs !== undefined) {
    for (const [k, v] of Object.entries(htmlAttrs)) {
      if (k !== 'lang' && !isBlockedAttr(k))
        attrStr += ` ${k}="${escAttr(v)}"`
    }
  }

  const prefix = `<!DOCTYPE html><html${attrStr}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${headExtra}</head><body>`
  return skipKeepScroll === true ? `${prefix}${body}</body></html>` : withKeepScroll(prefix, body, '</body></html>', hasSuspense)
}
