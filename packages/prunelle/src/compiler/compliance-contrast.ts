// RGAA 3.2 read from the app's own stylesheets: a rule that sets both its text colour and its background, in the light and the dark scheme, with the custom properties its stylesheet declares on :root.

export type ContrastRule = 'rgaa/contrast'

export interface ContrastFinding {
  offset: number
  message: string
}

type Scheme = 'light' | 'dark'
type Rgb = readonly [number, number, number]

interface StyleRule {
  selector: string
  /** Set by `@media (prefers-color-scheme)` or a `[data-theme]`, `.dark` or `.light` selector; undefined in both schemes. */
  scheme: Scheme | undefined
  decls: Map<string, string>
  offset: number
}

interface Tokens {
  base: Map<string, string>
  light: Map<string, string>
  dark: Map<string, string>
}

const COMMENT_RE = /\/\*[\s\S]*?\*\//g
const MEDIA_SCHEME_RE = /prefers-color-scheme\s*:\s*(light|dark)/
const SELECTOR_SCHEME_RE = /\[data-theme\s*=\s*["']?(light|dark)["']?\s*\]|\.(light|dark)\b/
// At-rules whose blocks hold no style rule.
const OPAQUE_AT_RULE_RE = /^@(?:keyframes|-webkit-keyframes|font-face|property|page|counter-style|font-feature-values)\b/
const HEX_RE = /^#([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i
const FUNCTION_COLOR_RE = /^(rgba?|hsla?)\(([^()]*)\)$/i
const FONT_SIZE_RE = /^([\d.]+)(px|rem|em|pt)$/
const BOLD_RE = /^(?:bold|bolder|\d{3,4})$/
const SIZE_KEYWORDS: Record<string, number> = {
  'xx-small': 9, 'x-small': 10, 'small': 13, 'medium': 16, 'large': 18, 'x-large': 24, 'xx-large': 32, 'xxx-large': 48,
}
// The 17 colours of CSS 2.1 and their common aliases; a name outside them is not resolved, so its rule is skipped.
const NAMED: Record<string, Rgb> = {
  black: [0, 0, 0], white: [255, 255, 255], gray: [128, 128, 128], grey: [128, 128, 128], silver: [192, 192, 192],
  red: [255, 0, 0], maroon: [128, 0, 0], yellow: [255, 255, 0], olive: [128, 128, 0], lime: [0, 255, 0], green: [0, 128, 0],
  aqua: [0, 255, 255], cyan: [0, 255, 255], teal: [0, 128, 128], blue: [0, 0, 255], navy: [0, 0, 128],
  fuchsia: [255, 0, 255], magenta: [255, 0, 255], purple: [128, 0, 128], orange: [255, 165, 0],
}
const MAX_VAR_DEPTH = 10

function schemeOfSelector(selector: string): Scheme | undefined {
  const match = SELECTOR_SCHEME_RE.exec(selector)
  return match === null ? undefined : (match[1] ?? match[2]) as Scheme
}

// The index of the parenthesis or brace closing the one at `open`, strings skipped.
function closing(css: string, open: number): number {
  const [opener, closer] = css[open] === '(' ? ['(', ')'] : ['{', '}']
  let depth = 0
  for (let i = open; i < css.length; i++) {
    const ch = css[i]
    if (ch === '"' || ch === '\'') {
      i = css.indexOf(ch, i + 1)
      if (i === -1)
        return css.length
    }
    else if (ch === opener) {
      depth++
    }
    else if (ch === closer && --depth === 0) {
      return i
    }
  }
  return css.length
}

// The declarations at the top of a rule's body; nested rules are left out.
function declarationsOf(body: string): Map<string, string> {
  const decls = new Map<string, string>()
  let start = 0
  for (let i = 0; i <= body.length; i++) {
    const ch = body[i]
    if (ch === '(' || ch === '{') {
      const end = closing(body, i)
      if (ch === '{')
        start = end + 1
      i = end
      continue
    }
    if (ch !== ';' && i !== body.length)
      continue
    const decl = body.slice(start, i)
    const colon = decl.indexOf(':')
    if (colon > 0)
      decls.set(decl.slice(0, colon).trim().toLowerCase(), decl.slice(colon + 1).replace(/!important\s*$/i, '').trim())
    start = i + 1
  }
  return decls
}

function styleRules(source: string): StyleRule[] {
  const css = source.replace(COMMENT_RE, match => ' '.repeat(match.length))
  const rules: StyleRule[] = []
  const walk = (from: number, to: number, scheme: Scheme | undefined): void => {
    let start = from
    for (let i = from; i < to; i++) {
      const ch = css[i]
      if (ch === ';') {
        start = i + 1
        continue
      }
      if (ch !== '{')
        continue
      const end = closing(css, i)
      const prelude = css.slice(start, i)
      const selector = prelude.trim()
      if (selector.startsWith('@')) {
        if (!OPAQUE_AT_RULE_RE.test(selector))
          walk(i + 1, end, (MEDIA_SCHEME_RE.exec(selector)?.[1] as Scheme | undefined) ?? scheme)
      }
      else {
        rules.push({ selector, scheme: schemeOfSelector(selector) ?? scheme, decls: declarationsOf(css.slice(i + 1, end)), offset: start + prelude.length - prelude.trimStart().length })
      }
      i = end
      start = end + 1
    }
  }
  walk(0, css.length, undefined)
  return rules
}

// `:root`, `html` or `:host`, alone or with a theme qualifier: the places a stylesheet declares its tokens.
function isRootSelector(selector: string): boolean {
  return selector.split(',').every((part) => {
    const bare = part.replace(SELECTOR_SCHEME_RE, '').trim()
    return bare === '' || bare === ':root' || bare === 'html' || bare === ':host'
  })
}

function tokensOf(rules: readonly StyleRule[]): Tokens {
  const tokens: Tokens = { base: new Map(), light: new Map(), dark: new Map() }
  for (const rule of rules) {
    if (!isRootSelector(rule.selector))
      continue
    const into = rule.scheme === undefined ? tokens.base : tokens[rule.scheme]
    for (const [name, value] of rule.decls) {
      if (name.startsWith('--'))
        into.set(name, value)
    }
  }
  return tokens
}

// The arguments of a function call, split at its top-level commas.
function argsOf(inner: string): string[] {
  const args: string[] = []
  let start = 0
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '(') {
      i = closing(inner, i)
    }
    else if (inner[i] === ',') {
      args.push(inner.slice(start, i).trim())
      start = i + 1
    }
  }
  args.push(inner.slice(start).trim())
  return args
}

// `value` with its `var()` and `light-dark()` replaced for `scheme`; undefined when a variable is not declared and has no fallback.
function substitute(value: string, scheme: Scheme, tokens: Tokens, depth = 0): string | undefined {
  if (depth > MAX_VAR_DEPTH)
    return undefined
  const match = /\b(var|light-dark)\(/i.exec(value)
  if (match === null)
    return value
  const open = match.index + match[0].length - 1
  const end = closing(value, open)
  const args = argsOf(value.slice(open + 1, end))
  let replacement: string | undefined
  if (match[1]!.toLowerCase() === 'var') {
    const declared = tokens[scheme].get(args[0]!) ?? tokens.base.get(args[0]!)
    replacement = declared ?? (args.length > 1 ? args.slice(1).join(',') : undefined)
  }
  else {
    replacement = scheme === 'light' ? args[0] : args[1]
  }
  if (replacement === undefined)
    return undefined
  return substitute(value.slice(0, match.index) + replacement + value.slice(end + 1), scheme, tokens, depth + 1)
}

function channel(raw: string, max: number): number | undefined {
  const n = Number.parseFloat(raw)
  if (Number.isNaN(n))
    return undefined
  return raw.endsWith('%') ? (n / 100) * max : n
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  const k = (n: number): number => (n + h / 30) % 12
  const a = s * Math.min(l, 1 - l)
  const f = (n: number): number => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))))
  return [f(0), f(8), f(4)]
}

/** An opaque colour as sRGB channels; undefined for a translucent one, which shows what lies under it, and for any syntax not read here. */
export function parseColor(raw: string): Rgb | undefined {
  const value = raw.trim().toLowerCase()
  if (value in NAMED)
    return NAMED[value]
  const hex = HEX_RE.exec(value)?.[1]
  if (hex !== undefined) {
    const full = hex.length <= 4 ? [...hex].map(c => c + c).join('') : hex
    if (full.length === 8 && full.slice(6) !== 'ff')
      return undefined
    return [Number.parseInt(full.slice(0, 2), 16), Number.parseInt(full.slice(2, 4), 16), Number.parseInt(full.slice(4, 6), 16)]
  }
  const fn = FUNCTION_COLOR_RE.exec(value)
  if (fn === null)
    return undefined
  const parts = fn[2]!.split(/[\s,/]+/).filter(Boolean)
  if (parts.length < 3 || parts.length > 4 || (parts.length === 4 && channel(parts[3]!, 1) !== 1))
    return undefined
  if (fn[1]!.startsWith('rgb')) {
    const [r, g, b] = [channel(parts[0]!, 255), channel(parts[1]!, 255), channel(parts[2]!, 255)]
    return r === undefined || g === undefined || b === undefined ? undefined : [clamp255(r), clamp255(g), clamp255(b)]
  }
  const [h, s, l] = [hueDegrees(parts[0]!), channel(parts[1]!, 1), channel(parts[2]!, 1)]
  return h === undefined || s === undefined || l === undefined ? undefined : hslToRgb(((h % 360) + 360) % 360, clamp01(s), clamp01(l))
}

const clamp255 = (n: number): number => Math.max(0, Math.min(255, Math.round(n)))
const clamp01 = (n: number): number => Math.max(0, Math.min(1, n))

// A hue in degrees: a bare number or `deg`, or `grad`, `rad` and `turn`; any other unit is not read.
function hueDegrees(raw: string): number | undefined {
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(deg|grad|rad|turn)?$/.exec(raw)
  if (match === null)
    return undefined
  const n = Number.parseFloat(match[1]!)
  switch (match[2]) {
    case 'grad': return n * 0.9
    case 'rad': return n * 180 / Math.PI
    case 'turn': return n * 360
    default: return n
  }
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((c) => {
    const s = c / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}

/** The WCAG contrast ratio of two opaque colours, from 1 to 21. */
export function contrastRatio(a: Rgb, b: Rgb): number {
  const [la, lb] = [luminance(a), luminance(b)]
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

// A font size in px: a length (`em` read against the 16px default) or a keyword.
function pxOfSize(token: string): number | undefined {
  if (Object.hasOwn(SIZE_KEYWORDS, token))
    return SIZE_KEYWORDS[token]
  const size = FONT_SIZE_RE.exec(token)
  if (size === null)
    return undefined
  return Number.parseFloat(size[1]!) * (size[2] === 'rem' || size[2] === 'em' ? 16 : size[2] === 'pt' ? 4 / 3 : 1)
}

// Text from 24px, or from 18.66px when bold, needs 3:1 instead of 4.5:1; the size and weight come from `font-size` and `font-weight`, else from the `font` shorthand.
function isLargeText(decls: ReadonlyMap<string, string>): boolean {
  const shorthand = (decls.get('font') ?? '').toLowerCase().split(/\s+/)
  let px = pxOfSize((decls.get('font-size') ?? '').toLowerCase())
  if (px === undefined) {
    for (const token of shorthand) {
      px = pxOfSize(token.split('/')[0]!)
      if (px !== undefined)
        break
    }
  }
  if (px === undefined)
    return false
  const weight = (decls.get('font-weight') ?? shorthand.find(token => BOLD_RE.test(token)) ?? '').toLowerCase()
  const bold = BOLD_RE.test(weight) && (weight === 'bold' || weight === 'bolder' || Number.parseInt(weight, 10) >= 700)
  return px >= 24 || (bold && px >= 18.66)
}

const hexOf = (rgb: Rgb): string => `#${rgb.map(c => c.toString(16).padStart(2, '0')).join('')}`

/** Each rule of a stylesheet whose text colour and background, both set in the rule and both resolved, fall under the contrast RGAA 3.2 asks: 4.5:1, or 3:1 for large text. */
export function contrastFindings(code: string): ContrastFinding[] {
  const rules = styleRules(code)
  const tokens = tokensOf(rules)
  const findings: ContrastFinding[] = []
  for (const rule of rules) {
    const color = rule.decls.get('color')
    const background = rule.decls.get('background-color') ?? rule.decls.get('background')
    if (color === undefined || background === undefined)
      continue
    const min = isLargeText(rule.decls) ? 3 : 4.5
    const failing = new Map<string, Scheme[]>()
    for (const scheme of rule.scheme === undefined ? ['light', 'dark'] as const : [rule.scheme]) {
      const fg = parseColor(substitute(color, scheme, tokens) ?? '')
      const bg = parseColor(substitute(background, scheme, tokens) ?? '')
      if (fg === undefined || bg === undefined)
        continue
      const ratio = contrastRatio(fg, bg)
      if (ratio >= min)
        continue
      // Floored, so a ratio just under the minimum never prints as the minimum.
      const key = `${hexOf(fg)} on ${hexOf(bg)}, ${Math.floor(ratio * 100) / 100}:1`
      failing.set(key, [...failing.get(key) ?? [], scheme])
    }
    for (const [key, schemes] of failing) {
      const where = schemes.length === 2 || rule.scheme !== undefined ? '' : ` in the ${schemes[0]} scheme`
      findings.push({ offset: rule.offset, message: `[rgaa/contrast] "${rule.selector}" sets ${key}${where}, under the ${min}:1 RGAA 3.2 asks of ${min === 3 ? 'large ' : ''}text: darken one or lighten the other until they reach ${min}:1.` })
    }
  }
  return findings
}
