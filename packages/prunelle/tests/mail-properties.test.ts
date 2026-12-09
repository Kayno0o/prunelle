// Property tests for @prunellejs/mail: each property states an invariant a past fix restored (#460).
import { describe, expect, test } from 'bun:test'
import fc from 'fast-check'
import type { SentMail } from '../../plugin-mail/src/types'
import { Button, Email, Link } from '../../plugin-mail/src/components'
import { buildMimeMessage, dotStuffSmtpData, mailDomain } from '../../plugin-mail/src/mime'
import { renderOutboxHtml } from '../../plugin-mail/src/preview'
import { decodeHtmlEntities, htmlToText, renderMail } from '../../plugin-mail/src/render'
import { smtp } from '../../plugin-mail/src/smtp'
import { transportFromUrl } from '../../plugin-mail/src/transports'
import { validateAttachments, validateHeaders } from '../../plugin-mail/src/types'

const SAFE_SENT_AT = '2026-04-01T12:00:00.000Z'

function baseMail(overrides: Partial<SentMail> = {}): SentMail {
  return {
    id: 'msg-1',
    from: 'sender@example.test',
    to: ['rcpt@example.test'],
    subject: 'Hello',
    text: 'Body',
    sentAt: SAFE_SENT_AT,
    ...overrides,
  }
}

// Decode RFC 2047 UTF-8 Base64 encoded words back into a plain string.
function decodeRfc2047(headerVal: string): string {
  const words = [...headerVal.matchAll(/=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/g)]
  if (words.length === 0)
    return headerVal
  return words.map(m => Buffer.from(m[1]!, 'base64').toString('utf8')).join('')
}

// Decode RFC 2045 quoted-printable back into UTF-8 text.
function decodeQuotedPrintable(qp: string): string {
  const joined = qp.replace(/=\r\n/g, '')
  const bytes: number[] = []
  for (let i = 0; i < joined.length; i++) {
    if (joined[i] === '=' && /^[0-9A-F]{2}$/i.test(joined.slice(i + 1, i + 3))) {
      bytes.push(Number.parseInt(joined.slice(i + 1, i + 3), 16))
      i += 2
    }
    else {
      bytes.push(joined.charCodeAt(i))
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

// Extract unfolded headers from a MIME message header block.
function parseMimeHeaders(mime: string): Map<string, string> {
  const sep = mime.indexOf('\r\n\r\n')
  const head = sep === -1 ? mime : mime.slice(0, sep)
  const unfolded = head.replace(/\r\n([ \t])/g, '$1')
  const map = new Map<string, string>()
  for (const line of unfolded.split('\r\n')) {
    const colon = line.indexOf(':')
    if (colon !== -1)
      map.set(line.slice(0, colon), line.slice(colon + 1))
  }
  return map
}

describe('buildMimeMessage enforces header injection safety, RFC 2047/folding round-trip, quoted-printable, Bcc isolation, and From domain (677d9e5, b009372, 1fcaaac, 6f20d26, e7f38c2)', () => {
  const crlfNul = fc.constantFrom('\r', '\n', '\r\n', '\0')
  const safeWord = fc.stringMatching(/^[A-Za-z0-9._-]{1,12}$/)

  test('rejects CR/LF/NUL in any address, subject, id, domain, custom header, or attachment, plus reserved/invalid headers and unsafe filenames/MIME types', () => {
    const fieldArb = fc.constantFrom<'from' | 'to' | 'cc' | 'replyTo' | 'subject' | 'id' | 'domain'>('from', 'to', 'cc', 'replyTo', 'subject', 'id', 'domain')
    const reservedArb = fc.constantFrom('bcc', 'BCC', 'Content-Type', 'content-transfer-encoding', 'MIME-Version')
    const badHeaderName = fc.constantFrom('', 'X Bad', 'X:Bad', 'X\u00E9', 'X\x7F')
    const badFilename = fc.constantFrom('', '   ', 'a/b.txt', 'a\\b.txt', 'a\x01b.txt', 'a\x7Fb.txt')
    const badMime = fc.constantFrom('', 'text', 'text/plain/extra', 'text /plain', 'bad mime')

    fc.assert(fc.property(safeWord, crlfNul, safeWord, fieldArb, (a, bad, b, field) => {
      const injected = `${a}${bad}${b}`
      const mail = baseMail({
        ...(field === 'from' ? { from: `${injected}@example.test` } : {}),
        ...(field === 'to' ? { to: [`${injected}@example.test`] } : {}),
        ...(field === 'cc' ? { cc: [`${injected}@example.test`] } : {}),
        ...(field === 'replyTo' ? { replyTo: `${injected}@example.test` } : {}),
        ...(field === 'subject' ? { subject: injected } : {}),
        ...(field === 'id' ? { id: injected } : {}),
      })
      expect(() => buildMimeMessage(mail, field === 'domain' ? injected : undefined)).toThrow(RangeError)
      expect(() => validateHeaders({ 'X-Custom': injected })).toThrow(RangeError)
      expect(() => validateAttachments([{ filename: `${injected}.txt`, contentType: 'text/plain', content: 'x' }])).toThrow(RangeError)
    }), { numRuns: 100 })

    fc.assert(fc.property(reservedArb, badHeaderName, badFilename, badMime, (reserved, badName, badFile, badCt) => {
      expect(() => validateHeaders({ [reserved]: 'ok' })).toThrow(RangeError)
      expect(() => validateHeaders({ [badName]: 'ok' })).toThrow(RangeError)
      expect(() => validateAttachments([{ filename: badFile, contentType: 'text/plain', content: 'x' }])).toThrow(RangeError)
      expect(() => validateAttachments([{ filename: 'ok.txt', contentType: badCt, content: 'x' }])).toThrow(RangeError)
    }), { numRuns: 40 })
  })

  test('round-trips RFC 2047 subjects/display names and folded ASCII whitespace, omits Bcc, uses +0000 Date, and wraps base64/RFC 2231 attachments', () => {
    const nonAsciiChunk = fc.constantFrom('café', '日本語', '🚀', 'été', 'naïve', 'résumé')
    const unicodeChunk = fc.oneof(nonAsciiChunk, fc.constant('hello'))
    const unicodeSubject = fc.tuple(nonAsciiChunk, fc.array(unicodeChunk, { minLength: 1, maxLength: 9 }))
      .map(([first, rest]) => [first, ...rest].join(' '))
    const asciiToken = fc.stringMatching(/^[A-Za-z0-9]{1,12}$/)
    const asciiSpaces = fc.constantFrom(' ', '  ', '   ')
    const asciiSubject = fc.array(fc.tuple(asciiToken, asciiSpaces), { minLength: 1, maxLength: 16 })
      .map(pairs => pairs.map(([t, s]) => `${t}${s}`).join(''))

    fc.assert(fc.property(unicodeSubject, asciiSubject, fc.uint8Array({ minLength: 60, maxLength: 200 }), (uSubj, aSubj, payload) => {
      // 1. Unicode subject & display name: RFC 2047 encoded words <= 75 chars, pure 7-bit ASCII, exact round-trip; Bcc omitted.
      const uMime = buildMimeMessage(baseMail({
        from: `"${uSubj}" <sender@mail.example.test>`,
        bcc: ['secret-bcc@example.test'],
        subject: uSubj,
        attachments: [{ filename: `rapport-é-${uSubj.slice(0, 8)}.pdf`, contentType: 'application/pdf', content: payload }],
      }))
      const sepIdx = uMime.indexOf('\r\n\r\n')
      const uHead = uMime.slice(0, sepIdx)
      const uBody = uMime.slice(sepIdx + 4)
      expect(uHead).not.toContain('secret-bcc@example.test')
      expect(uHead).not.toMatch(/^Bcc:/im)
      expect(uHead).toMatch(/^Date: .*\+0000$/m)
      expect(uHead).not.toMatch(/^Date: .*GMT$/m)
      // Every header line is strictly 7-bit printable ASCII.
      for (const line of uHead.split('\r\n'))
        expect(line).toMatch(/^[\x20-\x7E\t]*$/)

      const uHeaders = parseMimeHeaders(uMime)
      const subjRaw = uHeaders.get('Subject')!.slice(1)
      for (const word of subjRaw.split(' '))
        expect(word.length).toBeLessThanOrEqual(75)
      expect(decodeRfc2047(subjRaw)).toBe(uSubj)

      const fromRaw = uHeaders.get('From')!.slice(1)
      expect(fromRaw.endsWith('<sender@mail.example.test>')).toBe(true)
      expect(decodeRfc2047(fromRaw.replace(/\s*<sender@mail\.example\.test>$/, ''))).toBe(uSubj)

      // Attachment carries RFC 2231 UTF-8 filename and base64 lines <= 76 chars.
      expect(uBody).toContain('filename*=UTF-8\'\'')
      const b64Section = uBody.split('Content-Transfer-Encoding: base64\r\n\r\n')[1]!.split('\r\n--')[0]!
      for (const line of b64Section.split('\r\n'))
        expect(line.length).toBeLessThanOrEqual(76)

      // 2. ASCII subject folding preserves exact internal & trailing whitespace upon RFC 5322 unfolding.
      const aMime = buildMimeMessage(baseMail({ subject: aSubj }))
      const aHeaders = parseMimeHeaders(aMime)
      expect(aHeaders.get('Subject')).toBe(` ${aSubj}`)
    }), { numRuns: 80 })
  })

  test('quoted-printable body stays 7-bit ASCII <= 76 chars per line, never ends with raw space/tab, and round-trips UTF-8 text', () => {
    const piece = fc.constantFrom('abc', '=', ' ', '\t', 'é', '🚀', 'longword1234567890', '\n', '\r\n', '\r')
    const bodyArb = fc.array(piece, { minLength: 0, maxLength: 40 }).map(a => a.join(''))

    fc.assert(fc.property(bodyArb, (body) => {
      const mime = buildMimeMessage(baseMail({ text: body }))
      const sep = mime.indexOf('\r\n\r\n')
      // Strip trailing `\r\n` appended by buildMimeMessage.
      const qpBody = mime.slice(sep + 4, -2)
      for (const line of qpBody.split('\r\n')) {
        expect(line.length).toBeLessThanOrEqual(76)
        expect(line).toMatch(/^[\x20-\x7E\t]*$/)
        if (line.length > 0)
          expect(line.endsWith(' ') || line.endsWith('\t')).toBe(false)
      }
      const expectedNormalized = body.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, '\r\n')
      expect(decodeQuotedPrintable(qpBody)).toBe(expectedNormalized)
    }), { numRuns: 120 })
  })

  test('dotStuffSmtpData doubles leading dots, terminates with \\r\\n.\\r\\n with no interior terminator, and unstuffs back', () => {
    const lineArb = fc.constantFrom('', '.', '..', '.hidden', 'normal', 'a.b', '...dots')
    const sepArb = fc.constantFrom('\n', '\r\n', '\r')

    fc.assert(fc.property(fc.array(lineArb, { minLength: 1, maxLength: 10 }), sepArb, (lines, sep) => {
      const raw = lines.join(sep)
      const stuffed = dotStuffSmtpData(raw)
      expect(stuffed.endsWith('\r\n.\r\n')).toBe(true)
      const bodyPart = stuffed.slice(0, -'\r\n.\r\n'.length)
      // No bare `\r\n.\r\n` inside the stuffed payload.
      expect(bodyPart).not.toContain('\r\n.\r\n')
      if (bodyPart.length > 0) {
        for (const line of bodyPart.split('\r\n'))
          expect(line === '.').toBe(false)
      }
      // Unstuffing recovers CRLF-normalized input (modulo trailing CRLF).
      const unstuffed = bodyPart.replace(/(^|\r\n)\.\./g, '$1.')
      const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, '\r\n').replace(/\r\n$/, '')
      expect(unstuffed).toBe(normalized)
    }), { numRuns: 100 })
  })

  test('mailDomain extracts valid ASCII domain from bare or angle-bracketed From and flows into Message-ID', () => {
    const label = fc.stringMatching(/^[a-z0-9]{1,8}$/)
    const domainArb = fc.array(label, { minLength: 2, maxLength: 3 }).map(parts => parts.join('.'))

    fc.assert(fc.property(label, domainArb, fc.boolean(), (local, dom, angle) => {
      const from = angle ? `Sender <${local}@${dom}>` : `${local}@${dom}`
      expect(mailDomain(from)).toBe(dom)
      const mime = buildMimeMessage(baseMail({ from, id: 'abc123' }))
      expect(mime).toContain(`Message-ID: <abc123@${dom}>`)
    }), { numRuns: 80 })

    // Invalid domains or missing `@` return undefined and fall back to localhost in Message-ID.
    const invalidFrom = fc.constantFrom('no-at-sign', 'user@', 'user@-bad.test', 'user@bad-.', 'user@bad host.test')
    fc.assert(fc.property(invalidFrom, (from) => {
      expect(mailDomain(from)).toBeUndefined()
      const mime = buildMimeMessage(baseMail({ from, id: 'abc123' }))
      expect(mime).toContain('Message-ID: <abc123@localhost>')
    }), { numRuns: 20 })
  })
})

describe('htmlToText avoids double-decoding/tag-stripping and preserves cells, img alt, and pre indentation (e078619)', () => {
  const tokenArb = fc.stringMatching(/^[a-z0-9]{2,8}$/)

  test('decodes entities once inside <a>, <pre>, and <img alt> without stripping encoded tags, even with U+E000 or quoted > in attrs', () => {
    fc.assert(fc.property(tokenArb, tokenArb, fc.boolean(), (word, cell2, withSentinel) => {
      const sentinel = withSentinel ? '\uE0000\uE000' : ''
      const url = `https://example.test/${word}`

      // Entity-encoded `<b>` and `&amp;lt;` inside <a> must decode once to `<b>&lt;` (never stripped or double-decoded).
      const linkHtml = `<p>${sentinel}<a data-href="https://wrong.test" title="a>b" href="${url}">&lt;b&gt;&amp;lt;${word}</a></p>`
      const linkText = htmlToText(linkHtml)
      expect(linkText).toContain(`${sentinel}<b>&lt;${word} (${url})`)
      expect(linkText).not.toContain('wrong.test')

      // Table cells stay separated by space.
      const tableText = htmlToText(`<table><tr><td>${word}</td><td>${cell2}</td></tr></table>`)
      expect(tableText).toBe(`${word} ${cell2}`)

      // <img alt> survives while data-alt is ignored.
      const imgText = htmlToText(`<p><img data-alt="wrong" title="x>y" alt="&lt;${word}&gt;" src="x.png"/></p>`)
      expect(imgText).toBe(`<${word}>`)

      // <pre> preserves internal leading spaces/indentation and does not double-decode.
      const preText = htmlToText(`<pre>\n  ${word}\n    &lt;${cell2}&gt;\n</pre>`)
      expect(preText).toBe(`  ${word}\n    <${cell2}>`)
    }), { numRuns: 100 })

    // Out-of-range numeric entities (> 0x10FFFF) are left verbatim instead of throwing.
    fc.assert(fc.property(fc.integer({ min: 0x110000, max: 0xFFFFFF }), (cp) => {
      const dec = `&#${cp};`
      const hex = `&#x${cp.toString(16)};`
      expect(decodeHtmlEntities(dec)).toBe(dec)
      expect(decodeHtmlEntities(hex)).toBe(hex)
    }), { numRuns: 50 })
  })
})

describe('Email, Link, Button, and preview enforce URL safety, lang propagation, and sandboxing (6f20d26, 677d9e5, 77b8a23)', () => {
  test('<Link> and <Button> accept safe URLs and refuse control chars, backslashes, protocol-relative //, and unsafe schemes', () => {
    const safePath = fc.stringMatching(/^\/(?:[a-z0-9_-][a-z0-9/_-]{0,11})?$/)
    const safeUrl = fc.oneof(
      safePath.map(p => `https://example.test${p}`),
      safePath.map(p => `http://example.test${p}`),
      fc.constant('mailto:hi@example.test'),
      fc.constant('tel:+33123456789'),
      safePath,
      fc.constant('#section'),
    )
    fc.assert(fc.property(safeUrl, (href) => {
      expect(Link({ href, children: 'go' }).__html).toContain('href="')
      expect(Button({ href, children: 'go' }).__html).toContain('href="')
    }), { numRuns: 80 })

    const unsafeUrl = fc.constantFrom(
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      '  java\tscript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      '//evil.test/path',
      '/\\evil.test',
      'https://example.test/\nbar',
      'https://example.test/\x00bar',
    )
    fc.assert(fc.property(unsafeUrl, (href) => {
      expect(() => Link({ href, children: 'x' })).toThrow(RangeError)
      expect(() => Button({ href, children: 'x' })).toThrow(RangeError)
    }), { numRuns: 30 })
  })

  test('renderMail preserves explicit Email lang and applies options.lang for omitted lang (both eager and lazy)', async () => {
    const langArb = fc.constantFrom('fr', 'en', 'de', 'es-ES', 'fr-FR')

    await fc.assert(fc.asyncProperty(langArb, langArb, async (explicitLang, defaultLang) => {
      const eagerDefault = await renderMail(Email({ children: 'hi' }), { lang: defaultLang })
      expect(eagerDefault.html).toContain(`<html lang="${defaultLang}" `)

      const lazyDefault = await renderMail(() => Email({ children: 'hi' }), { lang: defaultLang })
      expect(lazyDefault.html).toContain(`<html lang="${defaultLang}" `)

      const eagerExplicit = await renderMail(Email({ lang: explicitLang, children: 'hi' }), { lang: defaultLang })
      expect(eagerExplicit.html).toContain(`<html lang="${explicitLang}" `)

      const lazyExplicit = await renderMail(() => Email({ lang: explicitLang, children: 'hi' }), { lang: defaultLang })
      expect(lazyExplicit.html).toContain(`<html lang="${explicitLang}" `)
    }), { numRuns: 40 })
  })

  test('renderOutboxHtml always sandboxes iframes and escapes special HTML characters in all fields', () => {
    const hostile = fc.array(fc.constantFrom('<script>', '"', '\'', '&', '>', 'ok'), { minLength: 1, maxLength: 6 }).map(a => a.join(''))

    fc.assert(fc.property(hostile, hostile, (subj, body) => {
      const html = renderOutboxHtml([baseMail({
        subject: subj,
        html: `<p>${body}</p>`,
        text: body,
        attachments: [{ filename: `${subj}.txt`, contentType: 'text/plain', content: 'x' }],
      })], [])
      expect(html).toContain('<iframe sandbox="" srcdoc="')
      // Raw unescaped `<script>` never appears anywhere in the outbox page.
      expect(html).not.toContain('<script>')
    }), { numRuns: 60 })
  })
})

describe('transportFromUrl rejects non-own tls keys, invalid params, and never echoes credentials (efce8bf, 6f20d26, ec8e857)', () => {
  test('accepts only own TLS_PARAM_MODES keys, rejects Object.prototype keys, and never leaks secrets on invalid URLs', () => {
    const validTls = fc.constantFrom('true', '1', 'opportunistic', 'false', '0')
    fc.assert(fc.property(validTls, (tls) => {
      expect(transportFromUrl(`smtp://mail.example.test:587?tls=${tls}`)).toBeDefined()
    }), { numRuns: 20 })

    const invalidTls = fc.oneof(
      fc.constantFrom('toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty', 'yes', 'no', ''),
      fc.stringMatching(/^[a-z]{3,10}$/).filter(s => s !== 'true' && s !== 'false' && s !== 'opportunistic'),
    )
    fc.assert(fc.property(invalidTls, (tls) => {
      expect(() => transportFromUrl(`smtp://mail.example.test:587?tls=${tls}`)).toThrow(RangeError)
    }), { numRuns: 60 })

    // Invalid URLs containing secrets must never echo the secret in the thrown message.
    const secret = fc.stringMatching(/^SECRET_[A-Z0-9]{8,14}$/)
    fc.assert(fc.property(secret, (sec) => {
      let msg = ''
      try {
        transportFromUrl(`not a valid url with ${sec}`)
      }
      catch (err) {
        msg = (err as Error).message
      }
      expect(msg.length).toBeGreaterThan(0)
      expect(msg.includes(sec)).toBe(false)
    }), { numRuns: 50 })

    // Contradictory STARTTLS config and blank host throw RangeError.
    expect(() => smtp({ host: 'mail.example.test', secure: false, requireTls: true, disableStartTls: true })).toThrow(RangeError)
    expect(() => smtp({ host: '   ' })).toThrow(RangeError)
  })
})
