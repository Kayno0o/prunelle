// Property tests for the DOM runtime: each property states an invariant a past fix restored, checked over random programs (#453).
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import fc from 'fast-check'
import { actionStub } from '../src/dom/action'
import { setStyle } from '../src/dom/attrs'
import { fragInsert, insert, show, spread } from '../src/dom/extras'
import { frag, skipRange } from '../src/dom/claim'
import { delegate, effect, firstText, hydrate, mount, setText, template } from '../src/dom/index'
import { loop } from '../src/dom/loop'
import type { Signal } from '../src/reactivity/index'
import { onCleanup, root, signal } from '../src/reactivity/index'
import { ssrStyle } from '../src/ssr/index'
import { styleText } from '../src/style'

// A property runs thousands of programs, which takes seconds, and longer beside the rest of the suite.
setDefaultTimeout(60_000)

beforeAll(() => {
  GlobalRegistrator.register()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

function thrown(fn: () => void): unknown {
  try {
    fn()
  }
  catch (err) {
    return err
  }
  return undefined
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag)
  if (text !== undefined)
    e.textContent = text
  return e
}

// A node as a literal: an element as `<tag>text`, a text as `"data"`, a comment as `<!--data-->`.
function shape(n: Node): string {
  if (n.nodeType === 1)
    return `<${(n as Element).tagName.toLowerCase()}>${n.textContent}`
  if (n.nodeType === 3)
    return JSON.stringify((n as Text).data)
  return `<!--${(n as Comment).data}-->`
}

describe('a keyed list always shows its array and reuses, renders and disposes rows once (fe2d7dc, 95e6e55, c1f2b75, 82f713d)', () => {
  const UNIVERSE = 12
  type Kind = 'el' | 'frag' | 'text' | 'null' | 'empty'
  interface Item { k: number, v: number }

  const kinds = fc.oneof(
    { weight: 2, arbitrary: fc.constant<Kind[]>(Array.from({ length: UNIVERSE }, () => 'el')) },
    { weight: 3, arbitrary: fc.array(fc.constantFrom<Kind>('el', 'el', 'frag', 'text', 'null', 'empty'), { minLength: UNIVERSE, maxLength: UNIVERSE }) },
  )
  const keys = fc.uniqueArray(fc.nat(UNIVERSE - 1), { maxLength: UNIVERSE })
  const order = fc.array(fc.nat(99), { minLength: UNIVERSE, maxLength: UNIVERSE })

  // Each op turns the current keys into the next ones; the structured ones reach each reconcile fast path.
  type Op =
    | { t: 'replace', keys: number[] }
    | { t: 'swap-ends' | 'reverse' | 'empty' | 'same' }
    | { t: 'rotate', by: number }
    | { t: 'swap', i: number, j: number }
    | { t: 'remove', at: number, count: number }
    | { t: 'add', at: number, n: number, salt: number }
    | { t: 'shuffle', order: number[], drop: number }
  const structured: fc.Arbitrary<Op> = fc.oneof(
    keys.map(keys => ({ t: 'replace' as const, keys })),
    fc.constantFrom({ t: 'swap-ends' as const }, { t: 'reverse' as const }, { t: 'empty' as const }, { t: 'same' as const }),
    fc.record({ t: fc.constant('rotate' as const), by: fc.nat(UNIVERSE) }),
    fc.record({ t: fc.constant('swap' as const), i: fc.nat(UNIVERSE), j: fc.nat(UNIVERSE) }),
    fc.record({ t: fc.constant('remove' as const), at: fc.nat(UNIVERSE), count: fc.integer({ min: 1, max: 3 }) }),
    fc.record({ t: fc.constant('add' as const), at: fc.nat(UNIVERSE), n: fc.integer({ min: 1, max: 3 }), salt: fc.nat(99) }),
    fc.record({ t: fc.constant('shuffle' as const), order, drop: fc.nat(UNIVERSE) }),
  )
  const stepOp = fc.record({
    op: structured,
    // How the list is handed to the loop: an array, a Set or an iterator.
    wrap: fc.constantFrom('array', 'set', 'iterator'),
    // The keys whose render throws on this step.
    fail: fc.oneof({ weight: 3, arbitrary: fc.constant<number[]>([]) }, { weight: 1, arbitrary: fc.array(fc.nat(UNIVERSE - 1), { maxLength: 3 }) }),
  })

  function next(cur: number[], op: Op): number[] {
    const out = [...cur]
    switch (op.t) {
      case 'replace': return op.keys
      case 'empty': return []
      case 'same': return out
      case 'reverse': return out.reverse()
      case 'swap-ends':
        if (out.length > 1)
          [out[0], out[out.length - 1]] = [out[out.length - 1]!, out[0]!]
        return out
      case 'rotate':
        return out.length === 0 ? out : [...out.slice(op.by % out.length), ...out.slice(0, op.by % out.length)]
      case 'swap': {
        if (out.length > 1) {
          const i = op.i % out.length
          const j = op.j % out.length;
          [out[i], out[j]] = [out[j]!, out[i]!]
        }
        return out
      }
      case 'remove':
        out.splice(op.at % (out.length + 1), op.count)
        return out
      case 'add': {
        const unused = Array.from({ length: UNIVERSE }, (_, k) => k).filter(k => !out.includes(k))
        const added = unused.slice(op.salt % Math.max(unused.length, 1)).concat(unused).slice(0, op.n).filter((k, i, all) => all.indexOf(k) === i)
        out.splice(op.at % (out.length + 1), 0, ...added)
        return out
      }
      case 'shuffle':
        return out.sort((a, b) => op.order[a]! - op.order[b]!).slice(0, out.length - (op.drop % (out.length + 1)))
    }
  }

  test('after any sequence of updates the DOM is the array, survivors keep their nodes, every owner is disposed once, a throwing row waits for the next update', () => {
    const config = fc.record({
      kinds,
      lead: fc.boolean(),
      marker: fc.boolean(),
      withIndex: fc.boolean(),
      start: keys,
      steps: fc.array(stepOp, { maxLength: 8 }),
    })
    fc.assert(fc.property(config, ({ kinds, lead, marker, withIndex, start, steps }) => {
      const parent = el('div')
      const hr = el('hr')
      if (lead)
        parent.append(hr)
      const end = document.createComment('end')
      const tail = el('i', 'tail')
      if (marker)
        parent.append(end, tail)

      // The DOM calls the loop makes on its parent: any insertion, and the moves of a node already there.
      const calls = { insert: 0, move: 0, remove: 0 }
      const insertBefore = parent.insertBefore.bind(parent)
      parent.insertBefore = ((n: Node, ref: Node | null) => {
        calls.insert++
        if (n.nodeType !== 11 && n.parentNode === parent)
          calls.move++
        return insertBefore(n, ref)
      }) as typeof parent.insertBefore
      const removeChild = parent.removeChild.bind(parent)
      parent.removeChild = ((n: Node) => {
        calls.remove++
        return removeChild(n)
      }) as typeof parent.removeChild
      const allEl = kinds.every(k => k === 'el')

      const list = signal<Item[]>([])
      let wrap = 'array'
      const failing = new Set<number>()
      // One entry per render attempt: its key, its nodes, whether it threw and how often its cleanup ran.
      const attempts: { k: number, nodes: Node[], threw: boolean, cleaned: number }[] = []
      let counter = 0

      // What the DOM should hold: each live row's literal nodes, from the model and not from the kernel.
      const expectedShapes = (rows: { k: number, v: number, i: number }[], live: Set<number>): string[] => [
        ...(lead ? ['<hr>'] : []),
        ...rows.filter(r => live.has(r.k)).flatMap(({ k, v, i }) => {
          const at = withIndex ? `@${i}` : ''
          switch (kinds[k]!) {
            case 'el': return [`<li>${k}:${v}${at}`]
            case 'frag': return [`<a>${k}:${v}${at}`, `<b>${k}`]
            case 'text': return [JSON.stringify(`t${k}`)]
            default: return []
          }
        }),
        ...(marker ? ['<!--end-->', '<i>tail'] : []),
      ]

      root((dispose) => {
        loop(parent, marker ? end : null, () => (wrap === 'set' ? new Set(list.value) : wrap === 'iterator' ? list.value.values() : list.value), item => item.k, (item, index) => {
          const k = item.peek().k
          const attempt = { k, nodes: [] as Node[], threw: false, cleaned: 0 }
          attempts.push(attempt)
          onCleanup(() => { attempt.cleaned++ })
          if (failing.has(k)) {
            attempt.threw = true
            throw new Error(`boom ${k}`)
          }
          const label = (): string => `${item.value.k}:${item.value.v}${index === undefined || !withIndex ? '' : `@${index.value}`}`
          const text = document.createTextNode('')
          effect(() => setText(text, label()))
          switch (kinds[k]!) {
            case 'el': {
              const li = el('li')
              li.append(text)
              attempt.nodes = [li]
              return li
            }
            case 'frag': {
              const a = el('a')
              a.append(text)
              const b = el('b', String(k))
              attempt.nodes = [a, b]
              return frag(a, b)
            }
            case 'text': return `t${k}`
            case 'null': return null
            default: return ''
          }
        }, lead ? 1 : 0)

        let keysNow: number[] = []
        // key -> the attempt standing for its live row
        let live = new Map<number, number>()
        const run = (to: number[], fail: number[], how: string, op?: Op['t']): void => {
          failing.clear()
          for (const k of fail)
            failing.add(k)
          const before = attempts.length
          const items = to.map(k => ({ k, v: ++counter }))
          const prevLive = live
          wrap = how
          calls.insert = calls.move = calls.remove = 0
          const err = thrown(() => { list.value = items })
          const rendered = attempts.slice(before)

          // Only a key with no live row renders, and the DOM matches the array minus the rows that threw.
          expect(rendered.map(a => a.k).sort()).toEqual(to.filter(k => !prevLive.has(k)).sort())
          live = new Map()
          to.forEach((k) => {
            if (prevLive.has(k)) {
              live.set(k, prevLive.get(k)!)
              return
            }
            const id = before + rendered.findIndex(a => a.k === k)
            if (!attempts[id]!.threw)
              live.set(k, id)
          })
          const failed = rendered.filter(a => a.threw).map(a => `boom ${a.k}`)
          if (failed.length === 0) {
            expect(err).toBeUndefined()
          }
          else {
            expect(err).toBeInstanceOf(Error)
            // The first row to throw, in render order, is the error the writer gets.
            expect((err as Error).message).toBe(failed[0]!)
          }

          const survivors = to.filter(k => prevLive.has(k))
          const fresh = to.filter(k => !prevLive.has(k))
          if (op === 'same' && prevLive.size === keysNow.length)
            expect(calls).toEqual({ insert: 0, move: 0, remove: 0 })
          if (allEl) {
            // A row that stays is moved only when it is not on the longest run that kept its order, and rows added side by side go in with one insertion.
            const was = survivors.map(k => keysNow.indexOf(k))
            const best = was.map(() => 1)
            was.forEach((w, i) => was.slice(0, i).forEach((p, j) => { if (p < w) best[i] = Math.max(best[i]!, best[j]! + 1) }))
            // Two rows trading places cost two moves where one would do, once for each pair of them.
            let traded = 0
            if (to.length === keysNow.length) {
              keysNow.forEach((a, s) => keysNow.forEach((b, e) => {
                if (e > s && prevLive.has(a) && prevLive.has(b) && to[s] === b && to[e] === a)
                  traded++
              }))
            }
            expect(calls.move).toBeLessThanOrEqual(survivors.length - Math.max(0, ...best) + traded)
            const at = to.flatMap((k, i) => (prevLive.has(k) ? [] : [i]))
            if (prevLive.size === keysNow.length && fresh.length > 1 && at.at(-1)! - at[0]! + 1 === at.length && survivors.join() === keysNow.join())
              expect(calls.insert).toBeLessThanOrEqual(1)
          }

          const rows = items.map(({ k, v }, i) => ({ k, v, i }))
          const liveKeys = new Set(live.keys())
          const actual = [...parent.childNodes]
          expect(actual.map(shape)).toEqual(expectedShapes(rows, liveKeys))
          // Survivors are the very nodes they were, in order.
          const expectedNodes: Node[] = lead ? [hr] : []
          for (const k of to) {
            const attempt = attempts[live.get(k) ?? -1]
            // A text row's node is made by the loop: it is learnt when first shown, and must stay the same after.
            if (attempt !== undefined && attempt.nodes.length === 0 && kinds[k] === 'text')
              attempt.nodes = [actual[expectedNodes.length]!]
            expectedNodes.push(...attempt?.nodes ?? [])
          }
          if (marker)
            expectedNodes.push(end, tail)
          expect(actual.every((n, i) => n === expectedNodes[i])).toBe(true)
          // Every attempt not standing for a live row has been cleaned up exactly once, every live one not at all.
          const standing = new Set(live.values())
          attempts.forEach((a, id) => expect([id, a.cleaned]).toEqual([id, standing.has(id) ? 0 : 1]))
          keysNow = to
        }

        // The first list renders with nothing failing.
        run(start, [], 'array')
        for (const { op, wrap, fail } of steps)
          run(next(keysNow, op), fail, wrap, op.t)
        thrown(dispose)
        attempts.forEach(a => expect(a.cleaned).toBe(1))
      })
    }), { numRuns: 3000 })
  })
})

describe('hydrating any server markup gives the DOM of a fresh mount, and stays right after (35cde14, 83d37da, 82f713d, c1f2b75, 95e6e55, 6baa3f5, 931e56e)', () => {
  type Value = { k: 'none' | 'empty' } | { k: 'text', s: string } | { k: 'num', n: number } | { k: 'el', s: string } | { k: 'made', s: string } | { k: 'els', s: string[] } | { k: 'mixed', s: string, e: string } | { k: 'frag' | 'madeFrag', s: string, e: string }
  // What a branch renders. `frag` and `arr` claim server nodes; `made` and `madeFrag` are built by hand and claim none; `absent` is no else branch at all.
  type Kind = 'el' | 'frag' | 'text' | 'num' | 'empty' | 'arr' | 'tarr' | 'null' | 'false' | 'made' | 'madeFrag'
  interface Data { items: string[], cond: boolean, a: Value, t: string, yes: Kind, no: Kind | 'absent' }

  const word = fc.constantFrom('a', 'b', 'c', 'd', 'e', 'f', 'g1', 'h2')
  const value: fc.Arbitrary<Value> = fc.oneof(
    fc.constantFrom({ k: 'none' as const }, { k: 'empty' as const }),
    word.map(s => ({ k: 'text' as const, s })),
    fc.nat(9).map(n => ({ k: 'num' as const, n })),
    word.map(s => ({ k: 'el' as const, s })),
    word.map(s => ({ k: 'made' as const, s })),
    fc.array(word, { minLength: 1, maxLength: 3 }).map(s => ({ k: 'els' as const, s })),
    fc.record({ k: fc.constantFrom('mixed' as const, 'frag' as const, 'madeFrag' as const), s: word, e: word }),
  )
  const kind = fc.constantFrom<Kind>('el', 'frag', 'text', 'num', 'empty', 'arr', 'tarr', 'null', 'false', 'made', 'madeFrag')
  const data: fc.Arbitrary<Data> = fc.record({
    items: fc.uniqueArray(word, { maxLength: 5 }),
    cond: fc.boolean(),
    a: value,
    t: fc.oneof(fc.constant(''), word),
    yes: kind,
    no: fc.oneof(kind, fc.constant('absent' as const)),
  })

  const tRoot = template('<div><ul></ul><!--k[--><!--k]--><!--k[--><!--k]--><!--k[--><!--k]--><b>outer</b><em>outer</em><p> </p></div>')
  const tRow = template('<li> <!--k[--><!--k]--><ol></ol></li>')
  const tCell = template('<span> </span>')
  const tRange = template('<s> </s>')
  const tRangeEnd = template('<o>o</o>')
  const tYes = template('<b>yes</b>')
  const tNoA = template('<i>no</i>')
  const tNoB = template('<u>no</u>')
  const tYesB = template('<q>yes</q>')
  const tEm = template('<em> </em>')

  function emOf(s: string): Node {
    const e = tEm()
    setText(firstText(e), s)
    return e
  }

  // What a branch renders, whatever shape the app gives it: the yes side in <b> and <q>, the no side in <i> and <u>.
  function branchValue(yes: boolean, shape: Kind): unknown {
    const [first, second] = yes ? [tYes, tYesB] : [tNoA, tNoB]
    switch (shape) {
      case 'el': return first()
      case 'frag': return frag(first(), second())
      case 'text': return yes ? 'yes-text' : 'no-text'
      case 'num': return yes ? 7 : 8
      case 'empty': return ''
      case 'arr': return [first(), 'x', second()]
      case 'tarr': return [yes ? 'yes-text' : 'no-text', first(), second()]
      case 'null': return null
      case 'false': return false
      case 'made': return yes ? el('b', 'yes') : el('i', 'no')
      case 'madeFrag': {
        const f = document.createDocumentFragment()
        f.append(...(yes ? [el('b', 'yes'), el('q', 'yes')] : [el('i', 'no'), el('u', 'no')]))
        return f
      }
    }
  }

  interface Signals { items: Signal<string[]>, cond: Signal<boolean>, a: Signal<Value>, t: Signal<string>, yes: Kind, no: Kind | 'absent' }

  // The island: a list, a branch that is one element or two, a dynamic child of every shape, and a text.
  function view(d: Signals): () => Node {
    return () => {
      const root = tRoot() as HTMLElement
      const ul = root.firstChild!
      const branch = ul.nextSibling!
      const dynamic = skipRange(branch)!.nextSibling!
      const p = root.lastChild!
      // A row holds a branch and a list of its own, so a mismatch in either is none of the outer list's, and the outer list hears the next row's.
      loop(ul, null, () => d.items.value, x => x, (item) => {
        const li = tRow()
        const text = firstText(li)
        effect(() => setText(text, item.value))
        show(li, text.nextSibling, () => d.cond.value, () => tYes(), () => tNoA())
        loop(li.lastChild!, null, () => item.value.split(''), c => c, (c) => {
          const cell = tCell()
          effect(() => setText(firstText(cell), c.value))
          return cell
        })
        return li
      })
      const no = d.no
      show(root, branch, () => d.cond.value, () => branchValue(true, d.yes), no === 'absent' ? undefined : () => branchValue(false, no))
      insert(root, () => {
        const v = d.a.value
        switch (v.k) {
          case 'none': return null
          case 'empty': return ''
          case 'text': return v.s
          case 'num': return v.n
          case 'el': return emOf(v.s)
          case 'made': return el('em', v.s)
          case 'els': return v.s.map(emOf)
          case 'mixed': return [v.s, emOf(v.e)]
          case 'frag': return frag(emOf(v.s), emOf(v.e))
          case 'madeFrag': {
            const f = document.createDocumentFragment()
            f.append(el('em', v.s), el('em', v.e))
            return f
          }
        }
      }, dynamic)
      // The same items, backwards, two nodes a row, in a range of their own beside the other children.
      loop(root, skipRange(dynamic)!.nextSibling!, () => d.items.value.toReversed(), x => x, (item) => {
        const s = tRange()
        effect(() => setText(firstText(s), item.value))
        return item.value.length === 2 ? frag(s, tRangeEnd()) : frag(s)
      })
      effect(() => setText(firstText(p), d.t.value))
      return root
    }
  }

  function signals(d: Data): Signals {
    return { items: signal(d.items), cond: signal(d.cond), a: signal(d.a), t: signal(d.t), yes: d.yes, no: d.no }
  }

  function fresh(d: Data): string {
    const host = el('div')
    const dispose = mount(host, view(signals(d)))
    const html = host.innerHTML
    dispose()
    return html
  }

  interface Region { parent: Node, nodes: Node[], end: Node | null }

  // The nodes a mismatch can land in: the list's rows, the branch's range and the dynamic child's range.
  function regions(host: Element): Region[] {
    const root = host.firstChild!
    const ul = root.firstChild!
    const branch = ul.nextSibling!
    const dynamic = skipRange(branch)!.nextSibling!
    const range = (open: Node): Region => {
      const end = skipRange(open)
      const nodes: Node[] = []
      for (let n = open.nextSibling; n !== null && n !== end; n = n.nextSibling)
        nodes.push(n)
      return { parent: root, nodes, end }
    }
    return [{ parent: ul, nodes: [...ul.childNodes], end: null }, range(branch), range(dynamic), range(skipRange(dynamic)!.nextSibling!)]
  }

  function snapshot(host: Element): { list: string[], branch: string[], dynamic: string[], rest: string[] } {
    const [list, branch, dynamic, ranged] = regions(host).map(r => r.nodes)
    const inRegion = new Set([...list!, ...branch!, ...dynamic!, ...ranged!])
    return {
      list: [...list!, ...ranged!].map(shape),
      branch: branch!.map(shape),
      dynamic: dynamic!.map(shape),
      rest: [...host.firstChild!.childNodes].filter(n => !inRegion.has(n)).map(n => (n.nodeName === 'UL' ? '<ul>' : shape(n))),
    }
  }

  const subsequence = (part: string[], whole: string[]): boolean => {
    let at = 0
    for (const s of whole) {
      if (s === part[at])
        at++
    }
    return at === part.length
  }

  // The hydrated DOM is the fresh mount's. A node a branch or a dynamic child stepped over stays where it was, as an extension's node would, so after one of those the fresh nodes only have to be there in order.
  function expectFresh(host: Element, html: string, strayAllowed: boolean, tailExact = false): void {
    if (!strayAllowed) {
      expect(host.innerHTML).toBe(html)
      return
    }
    const scratch = el('div')
    scratch.innerHTML = html
    const got = snapshot(host)
    const want = snapshot(scratch)
    expect(got.rest).toEqual(want.rest)
    expect(got.list).toEqual(want.list)
    expect(subsequence(want.branch, got.branch)).toBe(true)
    expect(subsequence(want.dynamic, got.dynamic)).toBe(true)
    if (tailExact) {
      const last = (shapes: string[]): string | undefined => shapes.findLast(s => s !== '""')
      expect(last(got.branch)).toEqual(last(want.branch))
      expect(last(got.dynamic)).toEqual(last(want.dynamic))
    }
  }

  type Damage =
    | { t: 'inject', region: number, at: number, what: 'span' | 'text' | 'comment' }
    | { t: 'drop' | 'copy', region: number, at: number }
    | { t: 'swap', region: number, at: number, to: number }
    | { t: 'clear', region: number }
  const damage: fc.Arbitrary<Damage> = fc.oneof(
    fc.record({ t: fc.constant('inject' as const), region: fc.nat(3), at: fc.nat(6), what: fc.constantFrom('span' as const, 'text' as const, 'comment' as const) }),
    fc.record({ t: fc.constantFrom('drop' as const, 'copy' as const), region: fc.nat(3), at: fc.nat(6) }),
    fc.record({ t: fc.constant('swap' as const), region: fc.nat(3), at: fc.nat(6), to: fc.nat(6) }),
    fc.record({ t: fc.constant('clear' as const), region: fc.nat(3) }),
  )

  function perturb(host: Element, d: Damage): void {
    const { parent, nodes, end } = regions(host)[d.region]!
    switch (d.t) {
      case 'clear':
        nodes.forEach(n => (n as ChildNode).remove())
        break
      case 'inject': {
        const foreign = d.what === 'span' ? el('span', 'x') : d.what === 'text' ? document.createTextNode('x') : document.createComment('x')
        parent.insertBefore(foreign, nodes[d.at % (nodes.length + 1)] ?? end)
        break
      }
      case 'drop':
        (nodes[d.at % nodes.length] as ChildNode | undefined)?.remove()
        break
      case 'copy': {
        const ref = nodes[d.at % nodes.length]
        ref?.parentNode!.insertBefore(ref.cloneNode(true), ref.nextSibling)
        break
      }
      case 'swap': {
        const [a, b] = [nodes[d.at % nodes.length], nodes[d.to % nodes.length]]
        if (a !== undefined && b !== undefined && a !== b) {
          const mark = document.createComment('')
          parent.insertBefore(mark, a)
          parent.insertBefore(a, b)
          parent.insertBefore(b, mark)
          mark.remove()
        }
        break
      }
    }
  }

  type Write =
    | { t: 'items', v: string[] }
    | { t: 'cond', v: boolean }
    | { t: 'a', v: Value }
    | { t: 'text', v: string }
  const write: fc.Arbitrary<Write> = fc.oneof(
    fc.record({ t: fc.constant('items' as const), v: fc.uniqueArray(word, { maxLength: 5 }) }),
    fc.record({ t: fc.constant('cond' as const), v: fc.boolean() }),
    fc.record({ t: fc.constant('a' as const), v: value }),
    fc.record({ t: fc.constant('text' as const), v: fc.oneof(fc.constant(''), word) }),
  )

  test('a perturbed server markup recovers to the fresh mount, later writes keep it equal, and a mismatch is reported when the list differs', () => {
    const original = console.warn
    // The server's markup: the state's, another state's, or something that is not this island's root at all.
    const served = fc.oneof(
      { weight: 1, arbitrary: fc.constant(undefined) },
      { weight: 2, arbitrary: data },
      { weight: 1, arbitrary: fc.constantFrom('', '<span>stale</span>', 'text') },
    )
    fc.assert(fc.property(data, served, fc.array(damage, { maxLength: 3 }), fc.array(write, { maxLength: 6 }), (state, other, rawDamages, writes) => {
      const damages = typeof other === 'string' ? [] : rawDamages
      const warnings: string[] = []
      console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
      const host = el('div')
      document.body.append(host)
      try {
        // The server rendered `other`, or `state` when the data did not change.
        const stateHtml = fresh(state)
        const servedHtml = typeof other === 'string' ? other : other === undefined ? stateHtml : fresh(other)
        host.innerHTML = servedHtml
        for (const d of damages)
          perturb(host, d)
        const events: { from: string, detail: unknown }[] = []
        host.addEventListener('pru:hydration-mismatch', e => events.push({ from: (e.target as Element).nodeName, detail: (e as CustomEvent).detail }))
        // A list reports a mismatch unless it holds exactly its rows.
        const [lists, ranged] = typeof other === 'string' ? [[], []] : [regions(host)[0]!.nodes, regions(host)[3]!.nodes]
        const expectedRows = state.items.toReversed().flatMap(item => (item.length === 2 ? ['S', 'O'] : ['S']))
        const rangedExact = ranged.length === expectedRows.length && ranged.every((n, i) => n.nodeName === expectedRows[i])
        const foreign = lists.filter(n => n.nodeName !== 'LI').length
        const kept = lists.length - foreign
        // The rows beyond the server's are added, the server's beyond the rows and everything that is no row are removed.
        const detail = { removed: foreign + Math.max(0, kept - state.items.length), added: Math.max(0, state.items.length - kept) }
        const listMismatch = typeof other !== 'string' && detail.removed + detail.added > 0

        const s = signals(state)
        // The tree calls hydration makes, empty text nodes aside.
        const touched: string[] = []
        const proto = Node.prototype as unknown as Record<string, (...args: unknown[]) => unknown>
        const originals = (['insertBefore', 'appendChild', 'removeChild', 'replaceChild'] as const).map((name) => {
          const original = proto[name]!
          proto[name] = function (this: Node, node: unknown, ...rest: unknown[]) {
            if (!(node instanceof Node && node.nodeType === 3 && (node as Text).data === ''))
              touched.push(name)
            return original.call(this, node, ...rest)
          }
          return [name, original] as const
        })
        let dispose: () => void
        try {
          dispose = hydrate(host, view(s))
        }
        finally {
          for (const [name, original] of originals)
            proto[name] = original
        }
        const injected = damages.some(d => (d.region === 1 || d.region === 2) && (d.t === 'inject' || d.t === 'copy' || d.t === 'swap'))
        // A template that finds its node past another server node steps over it, so a head node of another markup stays; a tail node never does.
        const strayAllowed = injected || (typeof other === 'object' && servedHtml !== stateHtml)
        expectFresh(host, stateHtml, strayAllowed, !injected)
        if (other === undefined && damages.length === 0) {
          expect(warnings).toEqual([])
          expect(events).toEqual([])
          // Markup that is right is claimed as it stands: not a node taken out and put back. (An array is gathered into a fragment first, and a node made by hand replaces the server's.)
          const rebuilt = ['els', 'mixed', 'made', 'madeFrag'].includes(state.a.k) || [state.yes, state.no].some(k => ['arr', 'tarr', 'made', 'madeFrag'].includes(k))
          if (!rebuilt)
            expect(touched).toEqual([])
        }
        // The list in the <ul> reports exactly what it removed and added. The two-node rows report what is left over or missing as whole rows: a node lost from the end of a row is rebuilt without a word (the event counts whole rows, as the docs say, #458), so only exact markup and extra nodes are checked.
        expect(events.filter(e => e.from === 'UL').map(e => e.detail)).toEqual(listMismatch ? [detail] : [])
        const rangedEvents = events.filter(e => e.from === 'DIV').length
        if (rangedExact || typeof other === 'string')
          expect(rangedEvents).toBe(0)
        else if (ranged.length > expectedRows.length)
          expect(rangedEvents).toBeGreaterThan(0)

        const now = { ...state }
        for (const w of writes) {
          if (w.t === 'items') {
            now.items = w.v
            s.items.value = w.v
          }
          else if (w.t === 'cond') {
            now.cond = w.v
            s.cond.value = w.v
          }
          else if (w.t === 'a') {
            now.a = w.v
            s.a.value = w.v
          }
          else {
            now.t = w.v
            s.t.value = w.v
          }
          expectFresh(host, fresh(now), strayAllowed)
        }
        dispose()
      }
      finally {
        console.warn = original
        host.remove()
      }
    }), { numRuns: 4000 })
  })
})

describe('insert and show render any value, leave no stale node, and keep the old branch when the new one throws (02cc5d1, 931e56e, 6baa3f5, 95e6e55)', () => {
  // A `dyn` is a dynamic child of its own (fragInsert) showing the text signal `inner`, the way a nested component's child does.
  type Leaf = { t: 'skip', v: null | undefined | boolean | '' } | { t: 'text', v: string | number | bigint } | { t: 'el', s: string } | { t: 'ref', i: number } | { t: 'dyn' }
  type Spec = Leaf | { t: 'frag', kids: ({ el: string } | { text: string })[] } | { t: 'arr', items: Spec[] }
  const nothing: Spec = { t: 'skip', v: null }

  const word = fc.constantFrom('a', 'b', 'c', 'd')
  const leaf: fc.Arbitrary<Leaf> = fc.oneof(
    fc.constantFrom<Leaf>({ t: 'skip', v: null }, { t: 'skip', v: undefined }, { t: 'skip', v: true }, { t: 'skip', v: false }, { t: 'skip', v: '' }),
    fc.constant<Leaf>({ t: 'dyn' }),
    fc.oneof(word, fc.integer({ min: -2, max: 12 }), fc.bigInt({ min: 0n, max: 9n })).map(v => ({ t: 'text' as const, v })),
    word.map(s => ({ t: 'el' as const, s })),
    fc.nat(2).map(i => ({ t: 'ref' as const, i })),
  )
  const spec: fc.Arbitrary<Spec> = fc.letrec<{ spec: Spec }>(tie => ({
    spec: fc.oneof(
      { depthSize: 'small', maxDepth: 3 },
      leaf,
      fc.array(fc.oneof(word.map(el => ({ el })), word.map(text => ({ text }))), { maxLength: 3 }).map(kids => ({ t: 'frag' as const, kids })),
      fc.array(tie('spec'), { maxLength: 4 }).map(items => ({ t: 'arr' as const, items })),
    ),
  })).spec

  // Shared elements a value may hand over again and again, the way a component hands back a node it keeps.
  const pool = (): HTMLElement[] => [0, 1, 2].map(i => el('em', `ref${i}`))

  function build(s: Spec, refs: HTMLElement[], inner: Signal<string | null>): unknown {
    switch (s.t) {
      case 'skip':
      case 'text': return s.v
      case 'el': return el('em', s.s)
      case 'ref': return refs[s.i]
      case 'dyn': return fragInsert(() => inner.value)
      case 'frag': {
        const f = document.createDocumentFragment()
        for (const kid of s.kids)
          f.append('el' in kid ? el('em', kid.el) : document.createTextNode(kid.text))
        return f
      }
      case 'arr': return s.items.map(item => build(item, refs, inner))
    }
  }

  // The nodes a value stands for, as literals: what lands in the DOM when it is the whole value, or one item of an array.
  function shapes(s: Spec, inner: string | null): string[] {
    switch (s.t) {
      case 'skip': return []
      case 'text': return [JSON.stringify(String(s.v))]
      case 'el': return [`<em>${s.s}`]
      case 'ref': return [`<em>ref${s.i}`]
      case 'dyn': return ['<!---->', ...(inner === null ? [] : [JSON.stringify(inner)]), '<!---->']
      case 'frag': return s.kids.map(kid => ('el' in kid ? `<em>${kid.el}` : JSON.stringify(kid.text)))
      case 'arr': return s.items.flatMap(item => shapes(item, inner))
    }
  }

  const hasDyn = (s: Spec): boolean => s.t === 'dyn' || (s.t === 'arr' && s.items.some(hasDyn))
  const refsOf = (s: Spec): number[] => (s.t === 'ref' ? [s.i] : s.t === 'arr' ? s.items.flatMap(refsOf) : [])
  // A shared element in two places of one value can only be in one.
  const distinctRefs = (s: Spec): boolean => new Set(refsOf(s)).size === refsOf(s).length

  // The children of a parent; an insert keeps one text node for a value that is a text or nothing, and it can be empty.
  const kids = (parent: Node, keepEmptyText: boolean): Node[] => [...parent.childNodes].filter(n => keepEmptyText || !(n.nodeType === 3 && (n as Text).data === ''))

  function frame(withMarker: boolean): { parent: HTMLElement, pre: HTMLElement, post: HTMLElement, marker: Comment | null } {
    const parent = el('div')
    const pre = el('b', 'pre')
    const post = el('i', 'post')
    const marker = withMarker ? document.createComment('end') : null
    parent.append(pre)
    if (marker !== null)
      parent.append(marker, post)
    return { parent, pre, post, marker }
  }

  test('an insert always shows the flattened value, switching types leaves nothing behind, and a throwing value changes nothing', () => {
    // A step hands over a value, hands over one that throws, or writes the text a dynamic child of the current value shows.
    // Each is a new object: the signal only reruns on a value that is not the last one.
    type Step = { kind: 'value', s: Spec } | { kind: 'throw' } | { kind: 'inner', v: string | null }
    const step = fc.oneof(
      { weight: 6, arbitrary: spec.filter(distinctRefs).map((s): Step => ({ kind: 'value', s })) },
      { weight: 1, arbitrary: fc.constant(null).map((): Step => ({ kind: 'throw' })) },
      { weight: 3, arbitrary: fc.option(word, { nil: null }).map((v): Step => ({ kind: 'inner', v })) },
    )
    fc.assert(fc.property(fc.boolean(), fc.option(word, { nil: null }), fc.array(step, { minLength: 1, maxLength: 10 }), (withMarker, firstInner, steps) => {
      const { parent, pre, post, marker } = frame(withMarker)
      const refs = pool()
      const current = signal<{ s: Spec, throws: boolean }>({ s: nothing, throws: false })
      const inner = signal<string | null>(firstInner)
      // The calls the insert makes on its parent, to see it leave a node that stays alone.
      let calls = 0
      const insertBefore = parent.insertBefore.bind(parent)
      parent.insertBefore = ((n: Node, ref: Node | null) => { calls++; return insertBefore(n, ref) }) as typeof parent.insertBefore
      const removeChild = parent.removeChild.bind(parent)
      parent.removeChild = ((n: Node) => { calls++; return removeChild(n) }) as typeof parent.removeChild
      let last: Spec = nothing
      let shownInner: string | null = firstInner
      let frozen = false
      root((dispose) => {
        insert(parent, () => {
          const now = current.value
          if (now.throws)
            throw new Error('boom')
          return build(now.s, refs, inner)
        }, marker)
        for (const next of steps) {
          calls = 0
          const err = thrown(() => {
            if (next.kind === 'inner')
              inner.value = next.v
            else
              current.value = { s: next.kind === 'value' ? next.s : nothing, throws: next.kind === 'throw' }
          })
          expect(err === undefined).toBe(next.kind !== 'throw')
          if (next.kind === 'value') {
            if (next.s.t === 'ref' && last.t === 'ref' && next.s.i === last.i)
              expect(calls).toBe(0)
            last = next.s
            frozen = false
            shownInner = inner.peek()
          }
          // A run that throws ends what the last value's children were doing: its page stays, but no longer follows the text.
          else if (next.kind === 'throw') {
            frozen = true
          }
          else if (!frozen) {
            shownInner = next.v
          }
          // A value that is a text or nothing keeps one text node, maybe empty, and so does a dynamic child in it; any other leaves none.
          const text = last.t === 'text' || last.t === 'skip' || hasDyn(last)
          expect(kids(parent, !text).map(shape)).toEqual(['<b>pre', ...shapes(last, shownInner), ...(withMarker ? ['<!--end-->', '<i>post'] : [])])
          // The nodes around the value are the ones that were there, and an element the value left out is out of the page.
          expect(parent.firstChild).toBe(pre)
          expect(marker === null || (marker.parentNode === parent && marker.nextSibling === post)).toBe(true)
          refs.forEach((ref, i) => expect(ref.parentNode === parent).toBe(refsOf(last).includes(i)))
        }
        dispose()
      })
    }), { numRuns: 3000 })
  })

  test('a show renders the branch its condition picks, and a branch that throws leaves the old one standing with its cleanups unrun', () => {
    const branch = spec.filter(distinctRefs)
    const step = fc.record({ cond: fc.boolean(), throws: fc.boolean(), a: branch, b: branch })
    fc.assert(fc.property(fc.boolean(), fc.boolean(), fc.array(step, { minLength: 1, maxLength: 10 }), (withMarker, withElse, steps) => {
      const { parent, pre, post, marker } = frame(withMarker)
      const refs = pool()
      const cond = signal(false)
      const inner = signal<string | null>('z')
      let next: { a: Spec, b: Spec, throws: boolean } = { a: nothing, b: nothing, throws: false }
      // One entry per render attempt: how often its cleanup ran.
      const attempts: { cleaned: number }[] = []
      const render = (side: 'a' | 'b') => () => {
        attempts.push({ cleaned: 0 })
        const attempt = attempts.at(-1)!
        onCleanup(() => { attempt.cleaned++ })
        if (next.throws)
          throw new Error('boom')
        return build(next[side], refs, inner)
      }

      // What the page should hold: the branch shown, the attempt that rendered it, the condition the effect last saw, and which side is up.
      let shown: Spec = nothing
      let standing: number | undefined
      let seen = false
      let side = 2
      const check = (): void => {
        expect(kids(parent, true).map(shape)).toEqual(['<b>pre', ...shapes(shown, 'z'), ...(withMarker ? ['<!--end-->', '<i>post'] : [])])
        expect(parent.firstChild).toBe(pre)
        expect(marker === null || (marker.parentNode === parent && marker.nextSibling === post)).toBe(true)
        refs.forEach((ref, i) => expect(ref.parentNode === parent).toBe(refsOf(shown).includes(i)))
        attempts.forEach((a, i) => expect([i, a.cleaned]).toEqual([i, i === standing ? 0 : 1]))
      }

      root((dispose) => {
        show(parent, marker, () => cond.value, render('a'), withElse ? render('b') : undefined)
        // The condition starts false: the else branch renders at once.
        if (withElse)
          standing = 0
        check()

        for (const step of steps) {
          next = step
          const before = attempts.length
          let fails = false
          if (step.cond !== seen) {
            seen = step.cond
            const target = step.cond ? 1 : 2
            if (target !== side) {
              if (step.cond || withElse) {
                if (step.throws) {
                  fails = true
                }
                else {
                  shown = step.cond ? step.a : step.b
                  standing = before
                  side = target
                }
              }
              else {
                shown = nothing
                standing = undefined
                side = target
              }
            }
          }
          const err = thrown(() => { cond.value = step.cond })
          expect(err === undefined).toBe(!fails)
          check()
        }
        dispose()
        expect(attempts.every(a => a.cleaned === 1)).toBe(true)
      })
    }), { numRuns: 3000 })
  })
})

describe('delegated handlers run from the target up, to the one that cancels, and every error is reported (f7bed35)', () => {
  const level = fc.record({ handler: fc.boolean(), throws: fc.boolean(), stops: fc.boolean() })

  test('every handler up to the first cancel runs, the first error is thrown and the others reported', () => {
    delegate(['click'])
    const reported: unknown[] = []
    const failures: string[] = []
    const globals = globalThis as unknown as { reportError: (err: unknown) => void }
    const original = { report: globals.reportError, error: console.error }
    const onError = (e: Event): void => { failures.push((e as ErrorEvent).message) }

    fc.assert(fc.property(fc.array(level, { minLength: 1, maxLength: 6 }), (levels) => {
      // levels[0] is the target, the last one the outermost.
      const nodes: HTMLElement[] = levels.map(() => el('div'))
      nodes.forEach((n, i) => nodes[i + 1]?.append(n))
      document.body.append(nodes.at(-1)!)
      const seen: string[] = []
      const currents: boolean[] = []
      levels.forEach((l, i) => {
        if (!l.handler)
          return
        ;(nodes[i] as unknown as Record<string, unknown>).$$click = (e: Event) => {
          seen.push(`h${i}`)
          currents.push(e.currentTarget === nodes[i])
          if (l.stops)
            e.stopPropagation()
          if (l.throws)
            throw new Error(`e${i}`)
        }
      })
      reported.length = 0
      failures.length = 0
      globals.reportError = err => reported.push((err as Error).message)
      console.error = () => {}
      window.addEventListener('error', onError)
      try {
        nodes[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      }
      finally {
        window.removeEventListener('error', onError)
        globals.reportError = original.report
        console.error = original.error
        nodes.at(-1)!.remove()
      }

      const stop = levels.findIndex(l => l.handler && l.stops)
      const ran = levels.flatMap((l, i) => (l.handler && (stop === -1 || i <= stop) ? [i] : []))
      const errors = ran.filter(i => levels[i]!.throws).map(i => `e${i}`)
      expect(seen).toEqual(ran.map(i => `h${i}`))
      expect(currents.every(Boolean)).toBe(true)
      // The first error comes out of the dispatch, the later ones are reported.
      expect(failures).toEqual(errors.slice(0, 1))
      expect(reported).toEqual(errors.slice(1))
    }), { numRuns: 1000 })
  })
})

describe('a style object is the same declarations on the server, in the DOM, and after any change (9bd1a38)', () => {
  // A value the DOM would refuse for a property (a color for a font weight) is left out: a browser then keeps what was there, which is not the kernel's to change.
  const free = fc.oneof(fc.constantFrom('red', '10px', '0', 'auto', 'red !important', '1px solid red', 'calc(1px + 2px)', 'url(a.png)', 'a;b', 'red}', 'url(', '#fff'), fc.constantFrom(0, 1, 5, 1.5, -3, 100, Number.NaN, Number.POSITIVE_INFINITY))
  const entry: fc.Arbitrary<[string, unknown]> = fc.oneof(
    fc.tuple(fc.constantFrom('color', 'backgroundColor', 'background-color'), fc.constantFrom('red', '#fff', 'red !important')),
    fc.tuple(fc.constantFrom('opacity', 'zIndex', 'lineHeight', 'flexGrow', 'fontWeight'), fc.constantFrom(1, 5)),
    fc.tuple(fc.constantFrom('width', 'margin'), fc.constantFrom(0, 5, 10.5, '10px', 'auto', 'calc(1px + 2px)')),
    fc.tuple(fc.constantFrom('WebkitTransition', 'msTransform', 'MozAppearance', '--Accent', '--my-var', 'not a name', 'x;y'), free),
    fc.tuple(fc.constantFrom('color', 'width', 'opacity', 'zIndex', 'WebkitTransition', '--Accent'), fc.constantFrom(null, '', false, undefined)),
  )
  // One key per property: `backgroundColor` and `background-color` together are two declarations of one.
  const style = fc.array(entry, { maxLength: 5 }).map(entries => Object.fromEntries(entries))
    .filter(obj => new Set(Object.keys(obj).map(k => k.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`))).size === Object.keys(obj).length)
  // The declarations of a style, in no order: one applied over another can end up in a different order than one applied alone.
  const declarations = (css: string): string[] => css.split(';').map(d => d.trim()).filter(d => d !== '').sort()

  test('the server renders what the browser would parse, and the numbers get px unless the property takes none', () => {
    fc.assert(fc.property(style, (obj) => {
      const css = styleText(obj)
      expect(ssrStyle(obj)).toBe(css === '' ? '' : ` style="${css}"`)
      const a = el('div')
      setStyle(a, obj)
      const b = el('div')
      b.style.cssText = css
      expect(declarations(a.style.cssText)).toEqual(declarations(b.style.cssText))
    }), { numRuns: 2000 })
    // The unitless properties keep a bare number, any other gets px, a custom property is left alone.
    expect(styleText({ opacity: 0.5, zIndex: 3, lineHeight: 2, width: 5, WebkitBoxFlex: 1, msFlexGrow: 2, '--n': 4 })).toBe('opacity:0.5;z-index:3;line-height:2;width:5px;-webkit-box-flex:1;-ms-flex-grow:2;--n:4;')
    expect(styleText({ fontWeight: 600, flexShrink: 1, order: 2, tabSize: 4 })).toBe('font-weight:600;flex-shrink:1;order:2;tab-size:4;')
    // A custom property keeps its case; a declaration with no value, or one the browser would refuse, is left out.
    expect(styleText({ '--Accent': 'x', '--my-var': 1 })).toBe('--Accent:x;--my-var:1;')
    expect(styleText({ color: '', width: Number.NaN, height: Number.POSITIVE_INFINITY, margin: null, padding: false, top: undefined, left: 'a;b' })).toBe('')
  })

  test('after any run of styles, objects, strings and removals the element is as if the last had been given alone', () => {
    const change = fc.oneof({ weight: 3, arbitrary: style }, { weight: 1, arbitrary: fc.constantFrom(null, false, 'color: red', 'width: 3px !important') })
    fc.assert(fc.property(fc.array(change, { minLength: 1, maxLength: 5 }), (changes) => {
      const changed = el('div')
      for (const next of changes) {
        setStyle(changed, next)
        const alone = el('div')
        setStyle(alone, next)
        expect(declarations(changed.style.cssText)).toEqual(declarations(alone.style.cssText))
        expect(changed.hasAttribute('style') && changed.style.cssText !== '').toBe(alone.hasAttribute('style') && alone.style.cssText !== '')
        // Taking the style away takes the attribute with it.
        if (next === null || next === false)
          expect(changed.hasAttribute('style')).toBe(false)
      }
    }), { numRuns: 2000 })
  })

  test('giving the same style again touches no property', () => {
    fc.assert(fc.property(style, (obj) => {
      const target = el('div')
      setStyle(target, obj)
      let touched = 0
      const { setProperty, removeProperty } = target.style
      target.style.setProperty = (...args: Parameters<typeof setProperty>) => { touched++; return setProperty.apply(target.style, args) }
      target.style.removeProperty = (name: string) => { touched++; return removeProperty.call(target.style, name) }
      setStyle(target, { ...obj })
      expect(touched).toBe(0)
    }), { numRuns: 1000 })
  })

  test('a spread holding class and className, or for and htmlFor, is refused with its fix, as written together in markup', () => {
    for (const [a, b, pair] of [['class', 'className', 'class and className'], ['className', 'class', 'class and className'], ['for', 'htmlFor', 'for and htmlFor'], ['htmlFor', 'for', 'for and htmlFor']] as const) {
      const message = (thrown(() => {
        root((dispose) => {
          spread(el('label'), () => ({ [a]: 'x', [b]: 'y' }))
          dispose()
        })
      }) as Error).message
      expect(message).toBe(`prunelle: a spread holds both ${pair}: keep one, they set the same attribute.`)
    }
    // One of each pair alone is fine.
    const label = el('label')
    root((dispose) => {
      spread(label, () => ({ className: 'x', htmlFor: 'y' }))
      dispose()
    })
    expect([label.getAttribute('class'), label.getAttribute('for')]).toEqual(['x', 'y'])
  })

  test('a spread leaves an element as a fresh spread of the last props would, whatever the props before', () => {
    const value = fc.oneof(fc.constantFrom('a', 'b'), fc.constant(true), fc.constant(false), fc.constantFrom(null, undefined))
    const props = fc.record({
      id: value,
      title: value,
      hidden: value,
      class: value,
      className: value,
      htmlFor: value,
      for: value,
      style,
      'data-x': value,
      value: fc.constantFrom('v', '', null, undefined),
      checked: fc.boolean(),
    }, { requiredKeys: [] })
    // `class` and `className` (and `for` and `htmlFor`) together are one attribute given twice, refused in dev by the test above, so never generated here.
    const withStyle = fc.record({ props: props.filter(p => !('class' in p && 'className' in p) && !('for' in p && 'htmlFor' in p)), asString: fc.boolean() }).map(({ props, asString }) => (asString && props.style !== undefined ? { ...props, style: styleText(props.style) } : props))
    fc.assert(fc.property(withStyle, withStyle, (first, second) => {
      const make = (): HTMLInputElement => el('input')
      const changed = make()
      const source = signal<Record<string, unknown>>(first)
      root((dispose) => {
        spread(changed, () => source.value)
        source.value = second
        const alone = make()
        root((disposeAlone) => {
          spread(alone, () => second)
          // The attributes in no order (one added later comes later), the style by its declarations (a style string replaced by an empty object leaves `style=""`, which shows nothing), and the properties.
          const seen = (input: HTMLInputElement): unknown => ({
            attributes: [...input.attributes].filter(a => a.name !== 'style').map(a => `${a.name}=${a.value}`).sort(),
            style: declarations(input.getAttribute('style') ?? ''),
            value: input.value,
            checked: input.checked,
          })
          expect(seen(changed)).toEqual(seen(alone))
          // A text field's value and checked state are properties, and nothing but a string is a value.
          expect([alone.value, alone.checked, alone.hasAttribute('checked')]).toEqual([typeof second.value === 'string' ? second.value : '', second.checked === true, false])
          disposeAlone()
        })
        dispose()
      })
    }), { numRuns: 2000 })
  })
})

describe('a spread follows a style object changed in place, as a reactive store gives it (9bd1a38)', () => {
  test('the element shows the object as it is after each change', () => {
    const gone = fc.constantFrom(null, '')
    const entry = fc.oneof(
      fc.tuple(fc.constant('color'), fc.oneof(fc.constant('red'), gone)),
      fc.tuple(fc.constant('width'), fc.oneof(fc.constantFrom(5, '10px'), gone)),
      fc.tuple(fc.constant('opacity'), fc.oneof(fc.constant(1), gone)),
      fc.tuple(fc.constant('--Accent'), fc.oneof(fc.constantFrom('red', 5, 1), gone)),
    )
    const style = fc.array(entry, { maxLength: 4 }).map(entries => Object.fromEntries(entries))
    const declarationsOf = (target: HTMLElement): string[] => (target.getAttribute('style') ?? '').split(';').map(d => d.trim()).filter(d => d !== '').sort()
    fc.assert(fc.property(style, fc.array(style, { minLength: 1, maxLength: 4 }), (first, changes) => {
      const shared: Record<string, unknown> = { ...first }
      const version = signal(0)
      const target = el('div')
      root((dispose) => {
        spread(target, () => {
          void version.value
          return { style: shared }
        })
        for (const next of changes) {
          for (const k of Object.keys(shared))
            delete shared[k]
          Object.assign(shared, next)
          version.value++
          const alone = el('div')
          setStyle(alone, next)
          expect(declarationsOf(target)).toEqual(declarationsOf(alone))
        }
        dispose()
      })
    }), { numRuns: 1500 })
  })
})

describe('a client action always settles to a result, whatever the server answers (f567ffd)', () => {
  type Answer = { how: 'fail' } | { how: 'body', body: string, status: number }
  const answer: fc.Arbitrary<Answer> = fc.oneof(
    fc.constant<Answer>({ how: 'fail' }),
    fc.record({
      how: fc.constant('body' as const),
      body: fc.oneof(fc.constantFrom('', 'not json', 'null', '[]', '7', '{}', '{"ok":true}', '{"ok":true,"data":1}', '{"ok":false}', '{"ok":false,"error":"no"}', '{"ok":false,"error":"no","status":409}', '{"error":"bad"}', '{"message":"hm"}', '{"ok":"yes"}'), fc.jsonValue().map(v => JSON.stringify(v))),
      status: fc.constantFrom(200, 201, 204, 400, 404, 422, 500, 503),
    }),
  )

  test('the promise resolves to a result with a boolean ok, an error and a status when it failed', async () => {
    const original = globalThis.fetch
    try {
      await fc.assert(fc.asyncProperty(answer, fc.oneof(fc.constant(undefined), fc.jsonValue()), async (a, input) => {
        globalThis.fetch = (async () => {
          if (a.how === 'fail')
            throw new TypeError('network down')
          return new Response(a.body, { status: a.status })
        }) as unknown as typeof fetch
        const result = await actionStub('/_act/x')(input)
        expect(typeof result.ok).toBe('boolean')
        if (result.ok) {
          expect(a.how === 'body' && (JSON.parse(a.body === '' || a.body === 'not json' ? 'null' : a.body) as { ok?: unknown } | null)?.ok === true).toBe(true)
        }
        else {
          expect(typeof result.error).toBe('string')
          expect(typeof result.status).toBe('number')
          if (a.how === 'fail') {
            expect(result).toEqual({ ok: false, status: 0, error: 'network down' })
          }
        }
      }), { numRuns: 500 })
    }
    finally {
      globalThis.fetch = original
    }
  })

  test('each answer maps to its literal result', async () => {
    const original = globalThis.fetch
    const call = async (body: string, status: number): Promise<unknown> => {
      globalThis.fetch = (async () => new Response(body, { status })) as unknown as typeof fetch
      return actionStub('/_act/x')({})
    }
    try {
      expect(await call('{"ok":true,"data":1}', 200)).toEqual({ ok: true, data: 1 })
      expect(await call('{"ok":false,"error":"no"}', 409)).toEqual({ ok: false, error: 'no', status: 409 })
      expect(await call('{"ok":false,"error":"no","status":422}', 409)).toEqual({ ok: false, error: 'no', status: 422 })
      expect(await call('{"message":"hm"}', 500)).toEqual({ ok: false, status: 500, error: 'hm' })
      expect(await call('nope', 502)).toEqual({ ok: false, status: 502, error: 'HTTP 502' })
    }
    finally {
      globalThis.fetch = original
    }
  })
})
