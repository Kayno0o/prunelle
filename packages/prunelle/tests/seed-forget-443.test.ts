// A store write the object refuses is forgotten by its own index, not as "the last one recorded" (#443).

import { describe, expect, it } from 'bun:test'
import { testApp } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

const fixtures = useTempFixtures('prunelle-seed-forget-')

describe('a refused store write leaves the others it caused in the seeds', () => {
  it('keeps what the refusing object wrote to other state, and drops only the refused write', async () => {
    const root = fixtures.makeApp({
      'src/state.ts': `
        import { signal, store } from 'prunelle'
        export const items = signal(0)
        // A set trap that writes other shared state, then refuses.
        export const gate = store(new Proxy({ n: 1 } as Record<string, number>, {
          set() {
            items.value = 7
            return false
          },
        }))
      `,
      'src/components/Gate.tsx': `
        import { gate, items } from '../state'
        export function Gate() {
          try { gate.n = 2 } catch {}
          return <output id="gate">{items.value}</output>
        }
      `,
      'src/components/After.tsx': `
        import { gate, items } from '../state'
        export function After() {
          return <output id="after">{items.value}:{gate.n}</output>
        }
      `,
      'src/routes/index.tsx': `
        import { After } from '../components/After'
        import { Gate } from '../components/Gate'
        export default function Page() { return <main><Gate /><After /></main> }
      `,
    })
    await using app = await testApp({ root, prebuilt: false })
    const html = await (await app.get('/')).text()
    expect(app.errors).toEqual([])
    expect(html).toMatch(/<output id="after">(<!---->)?7<!---->:<!--k\[-->1<\/output>/)
    expect(html).toMatch(/s="\[\[&quot;\w+&quot;,\[\],7\]\]"/)
  }, 60_000)
})
