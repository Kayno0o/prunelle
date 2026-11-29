// YAML frontmatter parsing (via Bun.YAML) and source line lookup for diagnostics.

const CLOSING_LINE_RE = /^---[ \t]*$/

// Strips a leading UTF-8 BOM and normalizes CRLF to LF before frontmatter splitting.
function normalizeSource(source: string): string {
  const withoutBom = source.charCodeAt(0) === 0xFEFF ? source.slice(1) : source
  return withoutBom.replace(/\r\n/g, '\n')
}

// The YAML between the opening `---` line and the first line that is exactly `---` (the empty block included), and where the body starts.
function splitFrontmatter(normalized: string): { yaml: string, bodyStart: number } | undefined {
  if (!normalized.startsWith('---\n'))
    return undefined
  let lineStart = 4
  while (lineStart <= normalized.length) {
    const newline = normalized.indexOf('\n', lineStart)
    const lineEnd = newline === -1 ? normalized.length : newline
    if (CLOSING_LINE_RE.test(normalized.slice(lineStart, lineEnd)))
      return { yaml: normalized.slice(4, lineStart - 1), bodyStart: lineEnd + 1 }
    if (newline === -1)
      return undefined
    lineStart = newline + 1
  }
  return undefined
}

/** Parses full nested YAML frontmatter using Bun's native Zig `Bun.YAML.parse`. */
export function parseFrontmatter(source: string): { data: Record<string, unknown>, body: string } {
  const normalized = normalizeSource(source)
  const split = splitFrontmatter(normalized)
  if (split === undefined)
    return { data: {}, body: normalized }

  const rawYaml = split.yaml
  const body = normalized.slice(split.bodyStart)

  const parsed = rawYaml.trim() === '' ? {} : Bun.YAML.parse(rawYaml)
  const data = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {}
  return { data, body }
}

/** Finds the 1-based line number of a top-level frontmatter key for `prunelle check` diagnostics. */
export function findFrontmatterFieldLine(rawSource: string, fieldPath: string | undefined): number {
  const normalized = normalizeSource(rawSource)
  const split = splitFrontmatter(normalized)
  if (split === undefined)
    return 1
  if (!fieldPath)
    return 2
  const topKey = fieldPath.split('.')[0] ?? fieldPath
  const escaped = topKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const keyRe = new RegExp(`^\\s*${escaped}\\s*:`)
  const lines = split.yaml.split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (keyRe.test(lines[i]!))
      return i + 2
  }
  return 2
}
