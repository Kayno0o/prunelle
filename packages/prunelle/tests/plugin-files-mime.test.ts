import { describe, expect, it } from 'bun:test'
import { createFiles, FilesError, memoryFiles, sniffMime } from '../../plugin-files/src/index'

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
const SECRET = 'a-test-secret-that-is-long-enough-for-files'
const encoder = new TextEncoder()

function u16(value: number): number[] {
  return [value & 0xFF, value >> 8]
}

function u32(value: number): number[] {
  return [value & 0xFF, (value >> 8) & 0xFF, (value >> 16) & 0xFF, (value >>> 24) & 0xFF]
}

/** A real zip with the given entries, each stored or deflated, with a central directory. */
function zip(entries: Array<[name: string, content: string]>, method: 0 | 8 = 8): Uint8Array {
  const local: number[] = []
  const central: number[] = []
  for (const [name, content] of entries) {
    const raw = encoder.encode(content)
    const data = method === 8 ? Bun.deflateSync(raw) : raw
    const nameBytes = [...encoder.encode(name)]
    const offset = local.length
    const crc = Bun.hash.crc32(raw)
    local.push(...u32(0x04034B50), ...u16(20), ...u16(0), ...u16(method), ...u16(0), ...u16(0), ...u32(crc), ...u32(data.length), ...u32(raw.length), ...u16(nameBytes.length), ...u16(0), ...nameBytes, ...data)
    central.push(...u32(0x02014B50), ...u16(20), ...u16(20), ...u16(0), ...u16(method), ...u16(0), ...u16(0), ...u32(crc), ...u32(data.length), ...u32(raw.length), ...u16(nameBytes.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(offset), ...nameBytes)
  }
  const end = [...u32(0x06054B50), ...u16(0), ...u16(0), ...u16(entries.length), ...u16(entries.length), ...u32(central.length), ...u32(local.length), ...u16(0)]
  return Uint8Array.from([...local, ...central, ...end])
}

function office(mainPart: string, folder: string): Array<[string, string]> {
  return [
    ['[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/${folder}/main.xml" ContentType="${mainPart}"/></Types>`],
    [`${folder}/main.xml`, '<x/>'],
  ]
}

describe('@prunellejs/files MIME refinement (#441)', () => {
  it('names the OOXML documents inside a zip by their [Content_Types].xml, stored or deflated', () => {
    for (const method of [0, 8] as const) {
      expect(sniffMime(zip(office(`${DOCX}.main+xml`, 'word'), method))).toBe(DOCX)
      expect(sniffMime(zip(office(`${XLSX}.main+xml`, 'xl'), method))).toBe(XLSX)
      expect(sniffMime(zip(office(`${PPTX}.main+xml`, 'ppt'), method))).toBe(PPTX)
    }
  })

  it('keeps a zip that only imitates an office folder, or has no content types, as a zip', () => {
    expect(sniffMime(zip([['word/document.xml', '<x/>'], ['a.txt', 'hi']]))).toBe('application/zip')
    expect(sniffMime(zip(office('application/xml', 'word')))).toBe('application/zip')
    expect(sniffMime(zip(office(`${DOCX}.main+xml`.replace('document', 'document.macroEnabled'), 'word')))).toBe('application/zip')
    expect(sniffMime(Uint8Array.from([0x50, 0x4B, 0x03, 0x04, 1, 2, 3, 4, 5, 6]))).toBe('application/zip')
  })

  it('keeps a zip whose [Content_Types].xml lies about its size, or inflates past the cap, as a zip without inflating it', () => {
    const name = encoder.encode('[Content_Types].xml')
    const bomb = (zeros: number): Uint8Array => {
      const data = Bun.deflateSync(new Uint8Array(zeros))
      const local = [...u32(0x04034B50), ...u16(20), ...u16(0), ...u16(8), ...u16(0), ...u16(0), ...u32(0), ...u32(data.length), ...u32(100), ...u16(name.length), ...u16(0), ...name, ...data]
      const central = [...u32(0x02014B50), ...u16(20), ...u16(20), ...u16(0), ...u16(8), ...u16(0), ...u16(0), ...u32(0), ...u32(data.length), ...u32(100), ...u16(name.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(0), ...name]
      const end = [...u32(0x06054B50), ...u16(0), ...u16(0), ...u16(1), ...u16(1), ...u32(central.length), ...u32(local.length), ...u16(0)]
      return Uint8Array.from([...local, ...central, ...end])
    }
    // 200 MB of zeros deflate to about 200 KB (past the compressed cap); 40 MB to about 40 KB (under it, but past the output cap).
    for (const zeros of [200_000_000, 40_000_000]) {
      const archive = bomb(zeros)
      const rssBefore = process.memoryUsage().rss
      const started = performance.now()
      expect(sniffMime(archive)).toBe('application/zip')
      expect(performance.now() - started).toBeLessThan(100)
      expect(process.memoryUsage().rss - rssBefore).toBeLessThan(100 * 1024 * 1024)
    }
  })

  it('tells JSON and CSV from other text', () => {
    expect(sniffMime(encoder.encode('{"a": [1, 2, {"b": null}]}'))).toBe('application/json')
    expect(sniffMime(encoder.encode('[1, 2, 3]\n'))).toBe('application/json')
    expect(sniffMime(encoder.encode('{not json'))).toBe('text/plain')
    expect(sniffMime(encoder.encode('name,age\nann,31\nbob,"4,5"\n'))).toBe('text/csv')
    expect(sniffMime(encoder.encode('nom;age\r\nann;31\r\n'))).toBe('text/csv')
    expect(sniffMime(encoder.encode('Hello, world\n'))).toBe('text/plain')
    expect(sniffMime(encoder.encode('a,b\nc\n'))).toBe('text/plain')
  })

  it('takes a refined type for a file whose accept list names the broader one, and never the other way', async () => {
    const files = createFiles({ store: memoryFiles(), secret: SECRET, allow: ['application/zip', 'text/plain'] })
    await files.put(zip(office(`${DOCX}.main+xml`, 'word')), { key: 'a.docx' })
    await files.put(encoder.encode('{"a":1}'), { key: 'a.json' })
    await files.put(encoder.encode('a,b\n1,2\n'), { key: 'a.csv' })

    const onlyDocx = createFiles({ store: memoryFiles(), secret: SECRET, allow: [DOCX] })
    await onlyDocx.put(zip(office(`${DOCX}.main+xml`, 'word')), { key: 'ok.docx' })
    await expect(onlyDocx.put(zip([['word/document.xml', '<x/>']]), { key: 'fake.docx' })).rejects.toThrow(FilesError)
    await expect(onlyDocx.put(zip(office(`${XLSX}.main+xml`, 'xl')), { key: 'sheet.docx' })).rejects.toThrow(FilesError)

    const onlyPlain = createFiles({ store: memoryFiles(), secret: SECRET, allow: ['application/json'] })
    await expect(onlyPlain.put(encoder.encode('plain words'), { key: 'a.txt' })).rejects.toThrow(FilesError)
  })

  it('stores the refined type as the content type', async () => {
    const files = createFiles({ store: memoryFiles(), secret: SECRET, allow: ['*/*'] })
    const key = await files.put(zip(office(`${XLSX}.main+xml`, 'xl')), { key: 'book' })
    expect((await files.stat(key))?.contentType).toBe(XLSX)
    expect(key.endsWith('book')).toBe(true)
  })
})
