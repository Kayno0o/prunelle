// Narrows what the magic-byte sniffer found: plain text that is JSON or CSV, and a zip that is an OOXML document.

import { inflateRawSync } from 'node:zlib'

const MAX_JSON_BYTES = 1024 * 1024
const MAX_CONTENT_TYPES_BYTES = 64 * 1024
const MAX_ZIP_ENTRIES = 10_000
const EOCD_SIG = 0x06054B50
const CENTRAL_SIG = 0x02014B50
const LOCAL_SIG = 0x04034B50
const CONTENT_TYPES_PART = '[Content_Types].xml'
const MAX_CSV_LINES = 50
const CSV_DELIMITERS = [',', ';']

const OOXML_MAIN_PARTS: ReadonlyArray<readonly [string, string]> = [
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
]

/** The broader type a refined one is still allowed as: an accept list written for it keeps matching. */
export const REFINED_FROM: Readonly<Record<string, string>> = {
  'application/json': 'text/plain',
  'text/csv': 'text/plain',
  ...Object.fromEntries(OOXML_MAIN_PARTS.map(([, mime]) => [mime, 'application/zip'])),
}

function isJson(bytes: Uint8Array, text: string): boolean {
  const first = text.trimStart()[0]
  if (first !== '{' && first !== '[')
    return false
  if (bytes.byteLength > MAX_JSON_BYTES)
    return false
  try {
    JSON.parse(new TextDecoder().decode(bytes))
    return true
  }
  catch {
    return false
  }
}

function columns(line: string, delimiter: string): number {
  let count = 1
  let quoted = false
  for (const char of line) {
    if (char === '"')
      quoted = !quoted
    else if (char === delimiter && !quoted)
      count++
  }
  return count
}

// Two or more lines of one delimiter and one column count: a text that merely holds a comma is not a table.
function isCsv(head: string, truncated: boolean): boolean {
  const lines = head.split(/\r?\n/)
  if (truncated)
    lines.pop()
  const rows = lines.filter(line => line.trim() !== '').slice(0, MAX_CSV_LINES)
  if (rows.length < 2)
    return false
  return CSV_DELIMITERS.some((delimiter) => {
    const width = columns(rows[0]!, delimiter)
    return width > 1 && rows.every(row => columns(row, delimiter) === width)
  })
}

/** `text/plain` narrowed to `application/json` or `text/csv` when the text is one. `head` is the decoded start of `bytes`. */
export function refinePlainText(bytes: Uint8Array, head: string, truncated: boolean): string {
  if (isJson(bytes, head))
    return 'application/json'
  if (isCsv(head, truncated))
    return 'text/csv'
  return 'text/plain'
}

function readContentTypes(bytes: Uint8Array, view: DataView, centralOffset: number): string | undefined {
  const method = view.getUint16(centralOffset + 10, true)
  const compressed = view.getUint32(centralOffset + 20, true)
  const size = view.getUint32(centralOffset + 24, true)
  const localOffset = view.getUint32(centralOffset + 42, true)
  // The sizes are the archive's own claim: the compressed one is bounded here, the real output below.
  if (size > MAX_CONTENT_TYPES_BYTES || compressed > MAX_CONTENT_TYPES_BYTES || localOffset + 30 > bytes.byteLength || view.getUint32(localOffset, true) !== LOCAL_SIG)
    return undefined
  const start = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true)
  const data = bytes.subarray(start, start + compressed)
  if (data.byteLength !== compressed)
    return undefined
  try {
    if (method === 0)
      return new TextDecoder().decode(data)
    return method === 8 ? new TextDecoder().decode(inflateRawSync(data, { maxOutputLength: MAX_CONTENT_TYPES_BYTES })) : undefined
  }
  catch {
    return undefined
  }
}

function findEndOfCentralDirectory(view: DataView): number {
  const lowest = Math.max(0, view.byteLength - 22 - 0xFFFF)
  for (let at = view.byteLength - 22; at >= lowest; at--) {
    if (view.getUint32(at, true) === EOCD_SIG)
      return at
  }
  return -1
}

/** `application/zip` narrowed to the OOXML type its `[Content_Types].xml` names for the main part, or left as it is. */
export function refineZip(bytes: Uint8Array): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const end = findEndOfCentralDirectory(view)
  if (end < 0)
    return 'application/zip'
  const entries = Math.min(view.getUint16(end + 10, true), MAX_ZIP_ENTRIES)
  let offset = view.getUint32(end + 16, true)
  for (let i = 0; i < entries; i++) {
    if (offset + 46 > bytes.byteLength || view.getUint32(offset, true) !== CENTRAL_SIG)
      break
    const nameLength = view.getUint16(offset + 28, true)
    const name = new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + nameLength))
    if (name === CONTENT_TYPES_PART) {
      const xml = readContentTypes(bytes, view, offset)
      return OOXML_MAIN_PARTS.find(([part]) => xml?.includes(part))?.[1] ?? 'application/zip'
    }
    offset += 46 + nameLength + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true)
  }
  return 'application/zip'
}
