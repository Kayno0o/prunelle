// RGPD Article 20 portable ZIP archive generator backed by Bun 1.5's native `Bun.Archive({ format: 'zip' })`.

export interface UserDataZipOptions {
  /** Download filename for `Content-Disposition` (default `'account.zip'`). */
  filename?: string | undefined
  /** ZIP compression algorithm (`'deflate'` default, `'store'`, or `'zstd'`). */
  compress?: 'deflate' | 'store' | 'zstd' | undefined
  /** Compression level (1–12 for deflate, 1–22 for zstd). */
  level?: number | undefined
  /** Extra binary or text files to include under `files/` (e.g. user uploads). */
  files?: Readonly<Record<string, string | Uint8Array | Blob>> | undefined
}

const UNSAFE_SEG_RE = /[^a-zA-Z0-9._-]+/g
const SAFE_FILENAME_RE = /[^a-zA-Z0-9._-]+/g

function safeSegment(name: string, fallback: string): string {
  const cleaned = name.replace(UNSAFE_SEG_RE, '_').replace(/^\.+/, '').slice(0, 80)
  return cleaned === '' ? fallback : cleaned
}

function safeNestedPath(raw: string): string | undefined {
  const parts = raw.split(/[\\/]+/).filter(p => p !== '' && p !== '.' && p !== '..')
  if (parts.length === 0)
    return undefined
  return parts.map((p, i) => safeSegment(p, `file-${i}`)).join('/')
}

function safeDownloadName(raw: string | undefined): string {
  const base = (raw ?? 'account.zip').split(/[\\/]/).pop() ?? 'account.zip'
  const cleaned = base.replace(SAFE_FILENAME_RE, '_').replace(/^\.+/, '')
  if (cleaned === '')
    return 'account.zip'
  return cleaned.endsWith('.zip') ? cleaned : `${cleaned}.zip`
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** Packages a user-data export (e.g. from `USER_DATA_SERVICE` / `auth.exportUser`) into a portable RGPD Article 20 ZIP archive via `Bun.Archive`. */
export async function exportUserDataZip(
  dump: Record<string, unknown>,
  options: UserDataZipOptions = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const entries: Record<string, string | Uint8Array | Blob> = {}
  const manifestLines: string[] = [
    'Personal Data Export (RGPD Article 20 — Right to Data Portability)',
    `Generated: ${new Date().toISOString()}`,
    '',
    'Files included:',
    '- account.json (complete machine-readable JSON export)',
  ]

  entries['account.json'] = `${JSON.stringify(dump, null, 2)}\n`

  for (const [key, value] of Object.entries(dump)) {
    if (key === 'data' && isPlainRecord(value)) {
      for (const [source, rows] of Object.entries(value)) {
        const path = `data/${safeSegment(source, 'source')}.json`
        entries[path] = `${JSON.stringify(rows, null, 2)}\n`
        manifestLines.push(`- ${path}`)
      }
      continue
    }
    const path = `${safeSegment(key, 'section')}.json`
    if (path !== 'account.json') {
      entries[path] = `${JSON.stringify(value, null, 2)}\n`
      manifestLines.push(`- ${path}`)
    }
  }

  if (options.files !== undefined) {
    for (const [rawPath, content] of Object.entries(options.files)) {
      const safe = safeNestedPath(rawPath)
      if (safe === undefined)
        continue
      const path = `files/${safe}`
      entries[path] = content
      manifestLines.push(`- ${path}`)
    }
  }

  entries['README.txt'] = `${manifestLines.join('\n')}\n`

  const archive = new Bun.Archive(entries, {
    format: 'zip',
    compress: options.compress ?? 'deflate',
    ...(options.level !== undefined ? { level: options.level } : {}),
  })
  const bytes = await archive.bytes()
  return bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes)
}

/** Returns a downloadable `application/zip` `Response` (`Cache-Control: no-store`) for an RGPD Article 20 user-data export. */
export async function userDataZipResponse(
  dump: Record<string, unknown>,
  options: UserDataZipOptions = {},
): Promise<Response> {
  const bytes = await exportUserDataZip(dump, options)
  const filename = safeDownloadName(options.filename)
  return new Response(bytes, {
    status: 200,
    headers: {
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="${filename}"`,
      'cache-control': 'no-store',
    },
  })
}
