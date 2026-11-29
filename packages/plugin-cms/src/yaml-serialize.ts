// Frontmatter YAML output: plain serialization, and in-place edits that keep comments and keys the form does not own.

const YAML_PLAIN_SAFE_RE = /^[a-zA-Z0-9][a-zA-Z0-9 _./@+-]*$/
const YAML_RESERVED_RE = /^(?:true|false|yes|no|on|off|null|~|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?|0x[0-9a-f]+|0o[0-7]+|\.inf|-\.inf|\.nan)$/i
const TOP_KEY_RE = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|(?![-?:](?:[ \t]|$))(?:[^\s#&*!|>'"%@`[\]{},:]|:(?=\S))(?:[^\s:]|:(?=\S))*(?:[ \t]+(?!#)(?:[^\s:]|:(?=\S))+)*)[ \t]*:(?=\s|$)/
const FRONTMATTER_RE = /^---\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)/
const COMMENT_ONLY_LINE_RE = /^[ \t]*(?:#.*)?$/
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?$/

function serializeYamlScalar(value: unknown): string {
  if (value === null || value === undefined)
    return 'null'
  if (typeof value === 'boolean')
    return value ? 'true' : 'false'
  if (typeof value === 'number')
    return Number.isFinite(value) ? String(value) : 'null'
  if (value instanceof Date)
    return JSON.stringify(value.toISOString())
  const str = String(value)
  if (str.length === 0)
    return '""'
  if (str.includes('\n') || str.includes('\r'))
    return JSON.stringify(str)
  if (str.trim() !== str || YAML_RESERVED_RE.test(str) || !YAML_PLAIN_SAFE_RE.test(str))
    return JSON.stringify(str)
  return str
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)
}

function serializeYamlObject(obj: Record<string, unknown>, indent: number): string[] {
  const pad = ' '.repeat(indent)
  const lines: string[] = []
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined)
      continue
    const yamlKey = /^[a-zA-Z0-9_-]+$/.test(key) ? key : JSON.stringify(key)
    if (Array.isArray(value)) {
      if (value.length === 0) {
        lines.push(`${pad}${yamlKey}: []`)
      }
      else {
        lines.push(`${pad}${yamlKey}:`)
        lines.push(...serializeYamlArray(value, indent + 2))
      }
    }
    else if (isRecord(value)) {
      const inner = serializeYamlObject(value, indent + 2)
      if (inner.length === 0) {
        lines.push(`${pad}${yamlKey}: {}`)
      }
      else {
        lines.push(`${pad}${yamlKey}:`)
        lines.push(...inner)
      }
    }
    else {
      lines.push(`${pad}${yamlKey}: ${serializeYamlScalar(value)}`)
    }
  }
  return lines
}

function serializeYamlArray(arr: readonly unknown[], indent: number): string[] {
  const pad = ' '.repeat(indent)
  const lines: string[] = []
  for (const item of arr) {
    if (isRecord(item)) {
      const inner = serializeYamlObject(item, indent + 2)
      if (inner.length === 0) {
        lines.push(`${pad}- {}`)
      }
      else {
        lines.push(`${pad}- ${inner[0]!.slice(indent + 2)}`)
        for (let i = 1; i < inner.length; i++)
          lines.push(inner[i]!)
      }
    }
    else if (Array.isArray(item)) {
      lines.push(`${pad}- ${JSON.stringify(item)}`)
    }
    else {
      lines.push(`${pad}- ${serializeYamlScalar(item)}`)
    }
  }
  return lines
}

/** Serializes a frontmatter object into clean YAML text. */
export function serializeFrontmatterYaml(data: Record<string, unknown>): string {
  return serializeYamlObject(data, 0).join('\n')
}

interface Segment {
  readonly key: string
  readonly lead: string[]
  readonly lines: string[]
}

function decodeKey(raw: string): string {
  if (raw.startsWith('"')) {
    try {
      return JSON.parse(raw) as string
    }
    catch {
      return raw
    }
  }
  return raw.startsWith('\'') ? raw.slice(1, -1).replace(/''/g, '\'') : raw
}

// A top-level key owns the indented lines under it; comment and blank lines before the next key lead that key.
function splitSegments(lines: readonly string[]): { segments: Segment[], tail: string[] } {
  const segments: Segment[] = []
  let pending: string[] = []
  for (const line of lines) {
    const keyMatch = TOP_KEY_RE.exec(line)
    const current = segments.at(-1)
    if (keyMatch !== null) {
      segments.push({ key: decodeKey(keyMatch[1]!), lead: pending, lines: [line] })
      pending = []
    }
    else if (current === undefined || line.trim() === '' || line.startsWith('#')) {
      pending.push(line)
    }
    else {
      current.lines.push(...pending, line)
      pending = []
    }
  }
  return { segments, tail: pending }
}

function toIsoDate(value: unknown): string | undefined {
  if (value instanceof Date)
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString()
  if (typeof value === 'string' && ISO_DATE_RE.test(value)) {
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString()
  }
  return undefined
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date || b instanceof Date) {
    const isoA = toIsoDate(a)
    return isoA !== undefined && isoA === toIsoDate(b)
  }
  if (Array.isArray(a) || Array.isArray(b))
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameValue(v, b[i]))
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a).filter(k => a[k] !== undefined)
    return keys.length === Object.keys(b).filter(k => b[k] !== undefined).length
      && keys.every(k => Object.hasOwn(b, k) && sameValue(a[k], b[k]))
  }
  return a === b
}

// Keeps a `# note` after a plain one-line scalar when its value changes.
function trailingComment(oldLines: readonly string[], value: unknown): string {
  if (oldLines.length !== 1 || value === null || (typeof value === 'object' && !(value instanceof Date)))
    return ''
  const line = oldLines[0]!
  const match = /\s+#.*$/.exec(line)
  if (match === null || /["'[{]/.test(line.slice(line.indexOf(':') + 1, match.index)))
    return ''
  return match[0]
}

function rewriteSegment(segment: Segment, value: unknown): string[] {
  const fresh = serializeYamlObject({ [segment.key]: value }, 0)
  if (fresh.length === 1)
    fresh[0] += trailingComment(segment.lines, value)
  return [...segment.lead, ...fresh]
}

function readYamlBlock(source: string): string | undefined {
  const match = FRONTMATTER_RE.exec(source.replace(/\r\n/g, '\n'))
  return match === null ? undefined : (match[1] ?? '')
}

function parseYamlMapping(yaml: string): Record<string, unknown> | undefined {
  if (yaml.trim() === '')
    return {}
  try {
    const parsed: unknown = Bun.YAML.parse(yaml)
    if (parsed === null || parsed === undefined)
      return yaml.split('\n').every(line => COMMENT_ONLY_LINE_RE.test(line)) ? {} : undefined
    return isRecord(parsed) ? parsed : undefined
  }
  catch {
    return undefined
  }
}

/**
 * Edits the frontmatter of `source` to hold `data`: untouched keys keep their lines and comments, changed keys keep their leading comments,
 * keys outside `owned` are left alone, new keys are appended. Returns undefined when the source has no readable frontmatter.
 */
export function mergeFrontmatterYaml(
  source: string,
  data: Record<string, unknown>,
  owned: ReadonlySet<string> | undefined,
): string | undefined {
  const block = readYamlBlock(source)
  const oldData = block === undefined ? undefined : parseYamlMapping(block)
  if (block === undefined || oldData === undefined)
    return undefined
  const { segments, tail } = splitSegments(block.split('\n'))
  const out: string[] = []
  const seen = new Set<string>()
  for (const segment of segments) {
    seen.add(segment.key)
    const value = Object.hasOwn(data, segment.key) ? data[segment.key] : undefined
    if (owned !== undefined && !owned.has(segment.key))
      out.push(...segment.lead, ...segment.lines)
    else if (value === undefined)
      continue
    else if (sameValue(oldData[segment.key], value))
      out.push(...segment.lead, ...segment.lines)
    else
      out.push(...rewriteSegment(segment, value))
  }
  if (segments.length === 0 && tail.some(line => line.trim() !== ''))
    out.push(...tail)
  for (const [key, value] of Object.entries(data)) {
    if (!seen.has(key) && value !== undefined)
      out.push(...serializeYamlObject({ [key]: value }, 0))
  }
  if (segments.length > 0)
    out.push(...tail)
  return out.join('\n').replace(/\n+$/, '')
}
