// Property tests for @prunellejs/icons: each property states an invariant a past fix restored (#460).
import { afterAll, describe, expect, test } from 'bun:test'
import fc from 'fast-check'
import type { IconSet } from '../../plugin-icons/src/types'
import { iconData } from '../../plugin-icons/src/icon-data'
import { licenceProblem } from '../../plugin-icons/src/licence'
import { findIcons, relatedWords } from '../../plugin-icons/src/search'
import { svgHazard, svgIcon } from '../../plugin-icons/src/svg-dir'
import { decodedCacheSize, replaceTable } from '../../plugin-icons/src/table'

const safeIdArb = fc.stringMatching(/^[a-z][a-z0-9_-]{1,10}$/)

// Encode characters of a string with random HTML entities and ASCII whitespace/control noise.
function obfuscateWithEntities(text: string, modes: readonly number[], noise: readonly number[]): string {
  const named: Record<string, string> = { ':': '&colon;', '/': '&sol;', '(': '&lpar;', ')': '&rpar;' }
  const fillers = ['', ' ', '\t', '\n', '&#9;', '&#10;', '&#x09;', '&tab;', '&newline;']
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    const code = ch.charCodeAt(0)
    const mode = modes[i % modes.length]! % 5
    if (mode === 1)
      out += `&#${code};`
    else if (mode === 2)
      out += `&#x${code.toString(16)};`
    else if (mode === 3 && named[ch] !== undefined)
      out += named[ch]
    else if (mode === 4 && (i + 1 >= text.length || !/[0-9a-f;]/i.test(text[i + 1]!)))
      out += `&#x00${code.toString(16).toUpperCase()}`
    else
      out += ch
    out += fillers[noise[i % noise.length]! % fillers.length]!
  }
  return out
}

// Mix letter casing according to a bitmask array.
function randomCase(text: string, bits: readonly boolean[]): string {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    out += bits[i % bits.length] ? ch.toUpperCase() : ch.toLowerCase()
  }
  return out
}

describe('svgHazard catches scripts, event attrs, unsafe/external URLs and srcdoc without false positives (a5c108b, f805bf2, 7f1b646, 92dd5da, 41eea1f)', () => {
  const modeVec = fc.array(fc.nat(10), { minLength: 4, maxLength: 16 })
  const bitVec = fc.array(fc.boolean(), { minLength: 4, maxLength: 16 })

  test('detects javascript:, vbscript:, and data:text/html URLs across casing, control chars, entities, SMIL values, and url()', () => {
    const scheme = fc.constantFrom('javascript:alert(1)', 'vbscript:msgbox(1)', 'data:text/html,<svg>')
    const attr = fc.constantFrom('href', 'xlink:href', 'src', 'values', 'fill')
    const wrapper = fc.constantFrom<'direct' | 'smil' | 'css'>('direct', 'smil', 'css')

    fc.assert(fc.property(scheme, attr, wrapper, modeVec, modeVec, bitVec, (raw, attrName, kind, modes, noise, bits) => {
      const cased = randomCase(raw, bits)
      const payload = kind === 'css'
        ? `url(${cased})`
        : kind === 'smil'
          ? `safe;${cased}`
          : cased
      const encoded = obfuscateWithEntities(payload, modes, noise)
      const svg = `<svg viewBox="0 0 24 24"><a ${attrName}="${encoded}"><path d="M0 0"/></a></svg>`
      const hazard = svgHazard(svg)
      expect(hazard).toBeDefined()
      if (raw.startsWith('javascript:'))
        expect(hazard).toBe('a javascript: URL')
      else if (raw.startsWith('vbscript:'))
        expect(hazard).toBe('a vbscript: URL')
      else
        expect(hazard).toBe('a data:text/html URL')
    }), { numRuns: 150 })
  })

  test('rejects external URLs in href/xlink:href/src and url() while always allowing xmlns declarations', () => {
    const proto = fc.constantFrom('http://', 'https://', '//')
    const host = fc.stringMatching(/^[a-z]{2,8}\.[a-z]{2,4}$/)
    const path = fc.stringMatching(/^\/[a-z0-9/_-]{0,12}$/)
    const attr = fc.constantFrom('href', 'xlink:href', 'src')
    const nsPrefix = fc.constantFrom('xmlns', 'xmlns:xlink', 'xmlns:dc', 'xmlns:rdf')

    fc.assert(fc.property(proto, host, path, attr, nsPrefix, modeVec, modeVec, bitVec, (p, h, pa, a, ns, modes, noise, bits) => {
      const url = randomCase(`${p}${h}${pa}`, bits)
      const directEncoded = obfuscateWithEntities(url, modes, noise)
      expect(svgHazard(`<svg viewBox="0 0 24 24"><image ${a}="${directEncoded}"/></svg>`)).toBe('an external URL')

      const cssEncoded = obfuscateWithEntities(`url(${url})`, modes, noise)
      expect(svgHazard(`<svg viewBox="0 0 24 24"><rect filter="${cssEncoded}"/></svg>`)).toBe('an external URL')

      // Namespace URIs use http:// by spec and must never trigger external URL rejection.
      const nsSvg = `<svg ${ns}="http://${h}${pa}" viewBox="0 0 24 24"><path d="M0 0"/></svg>`
      expect(svgHazard(nsSvg)).toBeUndefined()
    }), { numRuns: 120 })
  })

  test('rejects <script>, <style>, <foreignObject>, on* attrs, and entity-encoded srcdoc while ignoring on*= inside non-event attr values', () => {
    const blockedTag = fc.constantFrom('script', 'style', 'foreignObject')
    const eventName = fc.stringMatching(/^on[a-z]{2,10}$/)
    const safeAttr = fc.constantFrom('data-note', 'aria-label', 'title', 'id')
    const safeValue = fc.stringMatching(/^[a-z0-9 _-]{0,12}$/)

    fc.assert(fc.property(blockedTag, eventName, safeAttr, safeValue, bitVec, (tag, ev, attr, val, bits) => {
      const casedTag = randomCase(tag, bits)
      expect(svgHazard(`<svg viewBox="0 0 24 24"><${casedTag}>x</${casedTag}></svg>`)).toBeDefined()

      const casedEv = randomCase(ev, bits)
      expect(svgHazard(`<svg viewBox="0 0 24 24"><path ${casedEv}="alert(1)"/></svg>`)).toBe('an on* event attribute')

      // Recursive srcdoc decoding catches hazards hidden inside entity-encoded HTML.
      const srcdoc = `&lt;${casedTag}&gt;x&lt;/${casedTag}&gt;`
      expect(svgHazard(`<svg viewBox="0 0 24 24"><iframe srcdoc="${srcdoc}"/></svg>`)).toBeDefined()

      // Non-event attributes whose quoted value merely contains `on*=` are safe.
      const safeSvg = `<svg viewBox="0 0 24 24"><path ${attr}="${val} ${ev}=1" d="M0 0"/></svg>`
      expect(svgHazard(safeSvg)).toBeUndefined()
    }), { numRuns: 120 })
  })
})

describe('svgIcon parses quoted > and lowercase viewBox, escapes root paint, scopes IDs, and rejects hazards (a5c108b, f805bf2, 92dd5da, 41eea1f)', () => {
  const coord = fc.integer({ min: -50, max: 50 })
  const dim = fc.integer({ min: 1, max: 512 })
  const viewBoxCase = fc.constantFrom('viewBox', 'viewbox', 'VIEWBOX', 'ViEwBoX')
  const paintAttr = fc.constantFrom('fill', 'stroke', 'color', 'stroke-linecap', 'fill-rule')

  test('parses any viewBox casing and quoted > in <svg> attrs, escapes root paint values, and refuses hazards', () => {
    const paintText = fc.array(fc.constantFrom('a', 'b', '0', '-', '"', '<', '>'), { minLength: 1, maxLength: 10 }).map(a => a.join(''))

    fc.assert(fc.property(coord, coord, dim, dim, viewBoxCase, paintAttr, paintText, (left, top, width, height, vbName, pName, pVal) => {
      // Single-quoted root paint attribute may hold `"`, `<`, `>`; title attr holds `>` to exercise SVG_RE.
      const cleanSvg = `<svg title="a>b" ${vbName}="${left} ${top} ${width} ${height}" ${pName}='${pVal}'><path d="M0 0"/></svg>`
      const icon = svgIcon(cleanSvg)
      expect(typeof icon).toBe('object')
      if (typeof icon === 'object') {
        expect(icon.left).toBe(left)
        expect(icon.top).toBe(top)
        expect(icon.width).toBe(width)
        expect(icon.height).toBe(height)
        const expected = pVal.replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
        expect(icon.body).toBe(`<g ${pName}="${expected}"><path d="M0 0"/></g>`)
      }

      // Hazardous SVGs must be rejected with an error string, never returned as an icon object.
      const unsafeSvg = `<svg ${vbName}="${left} ${top} ${width} ${height}"><style>.a{}</style><path d="M0 0"/></svg>`
      expect(typeof svgIcon(unsafeSvg)).toBe('string')
    }), { numRuns: 100 })
  })

  test('scopes every defined id and its internal references, leaves undefined refs alone, and separates distinct scope keys', () => {
    const scopeKeyArb = fc.stringMatching(/^[a-z0-9/_-]{3,16}$/)

    fc.assert(fc.property(safeIdArb, safeIdArb, scopeKeyArb, scopeKeyArb, (defId, extId, keyA, keyB) => {
      fc.pre(defId !== extId && keyA !== keyB)
      const svg = [
        '<svg viewBox="0 0 24 24">',
        `<defs><linearGradient id="${defId}"><stop/></linearGradient></defs>`,
        `<use href="#${defId}" xlink:href="#${extId}"/>`,
        `<path fill="url(#${defId})" mask="url(#${extId})" aria-labelledby="${defId} ${extId}"/>`,
        '</svg>',
      ].join('')

      const a = svgIcon(svg, keyA)
      const b = svgIcon(svg, keyB)
      expect(typeof a).toBe('object')
      expect(typeof b).toBe('object')
      if (typeof a !== 'object' || typeof b !== 'object')
        return

      // Defined ID is rewritten with a scope prefix across id, href, url(), and aria-labelledby.
      const idMatchA = /id="([^"]+)"/.exec(a.body!)
      const idMatchB = /id="([^"]+)"/.exec(b.body!)
      expect(idMatchA).not.toBeNull()
      expect(idMatchB).not.toBeNull()
      const scopedA = idMatchA![1]!
      const scopedB = idMatchB![1]!
      expect(scopedA).not.toBe(defId)
      expect(scopedA.endsWith(`-${defId}`)).toBe(true)
      expect(scopedA).not.toBe(scopedB)
      expect(a.body).toContain(`href="#${scopedA}"`)
      expect(a.body).toContain(`url(#${scopedA})`)
      expect(a.body).toContain(`aria-labelledby="${scopedA} ${extId}"`)
      // External / undefined ID references stay verbatim.
      expect(a.body).toContain(`xlink:href="#${extId}"`)
      expect(a.body).toContain(`mask="url(#${extId})"`)
    }), { numRuns: 100 })
  })
})

describe('licenceProblem allows only permissive SPDX allowlist (51f68e7)', () => {
  const permissiveArb = fc.constantFrom(
    'MIT',
    'MIT-0',
    'Apache-2.0',
    'ISC',
    '0BSD',
    'BSD-2-Clause',
    'BSD-3-Clause',
    'OFL-1.1',
    'MPL-2.0',
    'CC0-1.0',
    'Unlicense',
  )
  const restrictedArb = fc.constantFrom(
    '',
    '   ',
    'CC-BY-4.0',
    'CC BY 4.0',
    'CC-BY-NC-4.0',
    'CC-BY-SA-4.0',
    'CC-BY-NC-SA-4.0',
    'GPL-3.0',
    'AGPL-3.0-only',
    'LGPL-2.1',
    'MIT OR GPL-3.0',
    'Apache-1.1',
    'Proprietary',
    'Custom-1.0',
    'WTFPL',
  )
  const bitVec = fc.array(fc.boolean(), { minLength: 4, maxLength: 16 })

  test('returns undefined iff spdx matches the permissive allowlist regardless of casing or surrounding whitespace', () => {
    fc.assert(fc.property(permissiveArb, bitVec, fc.constantFrom('', ' ', '\t'), (spdx, bits, pad) => {
      const variant = `${pad}${randomCase(spdx, bits)}${pad}`
      expect(licenceProblem('test', { license: { spdx: variant } })).toBeUndefined()
    }), { numRuns: 100 })

    fc.assert(fc.property(restrictedArb, (spdx) => {
      const problem = licenceProblem('test', { license: { spdx }, author: { name: 'Author' } })
      expect(problem).toBeDefined()
      expect(problem!.detail.length).toBeGreaterThan(0)
      expect(problem!.fix.length).toBeGreaterThan(0)
    }), { numRuns: 60 })

    // Arbitrary non-allowlisted SPDX identifiers are never silently accepted.
    const unknownSpdx = fc.stringMatching(/^[A-Za-z][A-Za-z0-9.-]{1,18}$/).filter(
      s => !/^(?:MIT(?:-0)?|Apache-2\.0|ISC|0BSD|BSD-[\w.-]+|OFL-[\w.-]+|MPL-[\w.-]+|CC0-[\w.-]+|Unlicense)$/i.test(s),
    )
    fc.assert(fc.property(unknownSpdx, (spdx) => {
      expect(licenceProblem('test', { license: { spdx } })).toBeDefined()
    }), { numRuns: 100 })
  })
})

describe('iconData transforms match Iconify geometry and alias semantics (9e79b5c)', () => {
  // Apply an SVG transform attribute string (right-to-left) to point (x, y).
  function applySvgTransform(transform: string, x: number, y: number): [number, number] {
    const ops = [...transform.matchAll(/(translate|scale|rotate)\(([^)]+)\)/g)]
    let px = x
    let py = y
    for (let i = ops.length - 1; i >= 0; i--) {
      const kind = ops[i]![1]!
      const args = ops[i]![2]!.trim().split(/\s+/).map(Number)
      if (kind === 'translate') {
        px += args[0]!
        py += args[1] ?? 0
      }
      else if (kind === 'scale') {
        px *= args[0]!
        py *= args[1] ?? args[0]!
      }
      else if (kind === 'rotate') {
        const deg = args[0]!
        const cx = args[1] ?? 0
        const cy = args[2] ?? 0
        const dx = px - cx
        const dy = py - cy
        if (deg === 90) {
          px = cx - dy
          py = cy + dx
        }
        else if (deg === 180) {
          px = cx - dx
          py = cy - dy
        }
        else if (deg === -90) {
          px = cx + dy
          py = cy - dx
        }
      }
    }
    return [px, py]
  }

  const coord = fc.integer({ min: -20, max: 20 })
  const size = fc.integer({ min: 1, max: 64 })
  const rot = fc.integer({ min: -12, max: 12 })

  test('composed SVG transform maps original bounding box exactly onto output viewBox, rotate is mod-4 periodic, and double-flip equals rotate+2', () => {
    fc.assert(fc.property(coord, coord, size, size, fc.boolean(), fc.boolean(), rot, fc.integer({ min: -3, max: 3 }), (left, top, width, height, hFlip, vFlip, rotate, k) => {
      const set: IconSet = {
        prefix: 'ic',
        icons: {
          a: { body: '<path/>', left, top, width, height, hFlip, vFlip, rotate },
          aMod: { body: '<path/>', left, top, width, height, hFlip, vFlip, rotate: rotate + 4 * k },
          doubleFlip: { body: '<path/>', left, top, width, height, hFlip: true, vFlip: true, rotate },
          rotPlus2: { body: '<path/>', left, top, width, height, hFlip: false, vFlip: false, rotate: rotate + 2 },
          bad: { body: '<path/>', left, top, width: 0, height },
        },
        aliases: {
          al: { parent: 'a', hFlip: true, rotate: 1 },
          loop1: { parent: 'loop2' },
          loop2: { parent: 'loop1' },
        },
      }

      const d = iconData(set, 'a')!
      expect(d).toBeDefined()
      // Own prefix resolves identically.
      expect(iconData(set, 'ic:a')).toEqual(d)
      // Mod-4 rotation periodicity (including negative rotations).
      expect(iconData(set, 'aMod')).toEqual(d)
      // hFlip && vFlip is equivalent to rotate + 2 without scale.
      expect(iconData(set, 'doubleFlip')).toEqual(iconData(set, 'rotPlus2'))
      // Non-positive dimensions and alias cycles return undefined safely.
      expect(iconData(set, 'bad')).toBeUndefined()
      expect(iconData(set, 'loop1')).toBeUndefined()

      // Every original corner maps onto the output viewBox corners.
      const [vLeft, vTop, vWidth, vHeight] = d.viewBox.split(' ').map(Number) as [number, number, number, number]
      const transform = /transform="([^"]+)"/.exec(d.body)?.[1] ?? ''
      const corners: [number, number][] = [
        [left, top],
        [left + width, top],
        [left, top + height],
        [left + width, top + height],
      ]
      const mapped = corners.map(([x, y]) => applySvgTransform(transform, x, y))
      const xs = mapped.map(p => p[0])
      const ys = mapped.map(p => p[1])
      expect(Math.min(...xs)).toBeCloseTo(vLeft, 6)
      expect(Math.max(...xs)).toBeCloseTo(vLeft + vWidth, 6)
      expect(Math.min(...ys)).toBeCloseTo(vTop, 6)
      expect(Math.max(...ys)).toBeCloseTo(vTop + vHeight, 6)

      // Alias XORs flips and adds rotation.
      const aliasExpected = iconData({
        prefix: 'ic',
        icons: { a: { body: '<path/>', left, top, width, height, hFlip: !hFlip, vFlip, rotate: rotate + 1 } },
      }, 'a')
      expect(iconData(set, 'al')).toEqual(aliasExpected)
    }), { numRuns: 120 })
  })
})

describe('findIcons deduplicates names, respects joined-word strength floor, and bounds decoded cache (bbd69a6, a5e4e09, 41eea1f)', () => {
  afterAll(() => {
    replaceTable({})
  })

  test('never returns duplicate icon names and matches deduplicated input for any query and page', () => {
    const iconName = fc.array(fc.constantFrom('home', 'arrow', 'left', 'mail', 'user', 'check', 'star', 'lock'), { minLength: 1, maxLength: 3 }).map(parts => parts.join('-'))
    const query = fc.oneof(
      fc.constant(''),
      fc.constantFrom('home', 'arrow', 'left', 'mail', 'home arrow', 'missing'),
    )

    fc.assert(fc.property(
      fc.array(iconName, { minLength: 0, maxLength: 18 }),
      query,
      fc.nat(6),
      fc.integer({ min: 1, max: 12 }),
      (names, q, offset, limit) => {
        replaceTable({})
        const withDups = findIcons(names, q, { offset, limit })
        const deduped = findIcons([...new Set(names)], q, { offset, limit })
        expect(new Set(withDups).size).toBe(withDups.length)
        expect(withDups).toEqual(deduped)
      },
    ), { numRuns: 100 })
  })

  test('joined word answers both query words only when relation strength >= 0.5', () => {
    const mkWord = (prefix: string) => fc.stringMatching(/^[a-z]{4,6}$/).map(s => `${prefix}${s}`)

    fc.assert(fc.property(
      mkWord('axq'),
      mkWord('bmz'),
      mkWord('cwk'),
      mkWord('dvn'),
      mkWord('efp'),
      fc.integer({ min: 10, max: 45 }).map(n => n / 100),
      fc.integer({ min: 55, max: 95 }).map(n => n / 100),
      (w1, w2, relA, relB, relJoined, weak, strong) => {
        const joined = `${w1}${w2}`
        const names = [`${relA}-${relB}`, relJoined]

        // Weak joined relation (< 0.5): joined word does not answer both query words, so `relA-relB` (answering 2 words) wins even with smaller score.
        replaceTable({
          [w1]: `${relA} 20`,
          [w2]: `${relB} 20`,
          [joined]: `${relJoined} ${Math.round(weak * 100)}`,
        })
        const weakRes = findIcons(names, `${w1} ${w2}`)
        expect(weakRes[0]).toBe(`${relA}-${relB}`)

        // Strong joined relation (>= 0.5): joined target answers both words AND has higher score (strong >= 0.55 > 0.40), so it wins.
        replaceTable({
          [w1]: `${relA} 20`,
          [w2]: `${relB} 20`,
          [joined]: `${relJoined} ${Math.round(strong * 100)}`,
        })
        const strongRes = findIcons(names, `${w1} ${w2}`)
        expect(strongRes[0]).toBe(relJoined)
      },
    ), { numRuns: 60 })
  })

  test('unknown words never grow decodedCacheSize and querying > 1000 known words stays bounded at <= 1000', () => {
    const entries: Record<string, string> = {}
    for (let i = 0; i < 1050; i++)
      entries[`known${i}`] = `target${i % 20} 80`
    replaceTable(entries)

    fc.assert(fc.property(fc.array(fc.stringMatching(/^unk[a-z0-9]{2,8}$/), { minLength: 1, maxLength: 20 }), (unknowns) => {
      const before = decodedCacheSize()
      for (const u of unknowns)
        expect(relatedWords(u)).toEqual([])
      expect(decodedCacheSize()).toBe(before)
    }), { numRuns: 30 })

    for (let i = 0; i < 1050; i++)
      relatedWords(`known${i}`)
    expect(decodedCacheSize()).toBeLessThanOrEqual(1000)
  })
})
