import type { TypecheckRun } from '../src/cli/typecheck'
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatTypecheckError, typeErrors } from '../src/cli/typecheck'
import { Window } from 'happy-dom'
import { createReloadHub, makeDevReloadAssets } from '../src/dev/reload'
import { createDevTypecheck, reportTypeErrors } from '../src/dev/typecheck'

const BUN_CHECK_OUTPUT = `<error file="src/routes/index.tsx" line="12" column="16" code="TS2322">
Type 'string' is not assignable to type 'number'.
<source>
12 |       <Counter initial={'zero'} />
</source>
<related file="src/components/Counter.tsx" line="3" column="44">The expected type comes from property 'initial'</related>
</error>
<error code="TS2688">
Cannot find type definition file for 'bun'.
</error>
Found 2 errors in 1 file, checked 199 files [335.09ms]`

describe('#493 a typecheck\'s output read as one error per place', () => {
  test('bun check\'s blocks give each error its file, line and column, and one without a file keeps only its message', () => {
    expect(typeErrors(BUN_CHECK_OUTPUT).map(formatTypecheckError)).toEqual([
      'src/routes/index.tsx:12:16: error: TS2322: Type \'string\' is not assignable to type \'number\'.',
      'error: TS2688: Cannot find type definition file for \'bun\'.',
    ])
  })

  test('an error read from the app\'s files shows its line and a caret under its column, tabs kept, in either form (#497)', () => {
    const root = mkdtempSync(join(tmpdir(), 'prunelle-frame-'))
    try {
      mkdirSync(join(root, 'src/routes'), { recursive: true })
      writeFileSync(join(root, 'src/routes/index.tsx'), 'export default function Home() {\r\n\treturn <Counter initial={\'zero\'} />\r\n}\r\n')
      expect(typeErrors(BUN_CHECK_OUTPUT.replace('line="12" column="16"', 'line="2" column="18"'), root).map(formatTypecheckError)).toEqual([
        'src/routes/index.tsx:2:18: error: TS2322: Type \'string\' is not assignable to type \'number\'.\n2 | \treturn <Counter initial={\'zero\'} />\n    \t                ^',
        'error: TS2688: Cannot find type definition file for \'bun\'.',
      ])
      expect(typeErrors('src/routes/index.tsx(1,8): error TS1005: \';\' expected.\nsrc/gone.ts(1,1): error TS1005: \';\' expected.\nsrc/routes/index.tsx(9,1): error TS1005: \';\' expected.', root).map(formatTypecheckError)).toEqual([
        'src/routes/index.tsx:1:8: error: TS1005: \';\' expected.\n1 | export default function Home() {\n           ^',
        'src/gone.ts:1:1: error: TS1005: \';\' expected.',
        'src/routes/index.tsx:9:1: error: TS1005: \';\' expected.',
      ])
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('tsc and tsgo lines give the same form', () => {
    expect(typeErrors('src/a.tsx(4,7): error TS2304: Cannot find name \'x\'.\nsrc/b.ts(1,1): error TS1005: \';\' expected.').map(formatTypecheckError)).toEqual([
      'src/a.tsx:4:7: error: TS2304: Cannot find name \'x\'.',
      'src/b.ts:1:1: error: TS1005: \';\' expected.',
    ])
  })

  test('output in no known form is kept whole as one error', () => {
    expect(typeErrors('tsc crashed')).toEqual([{ message: 'tsc crashed' }])
  })
})

const RUN: TypecheckRun = { ran: true, tool: 'bun check' }

describe('#493 prunelle dev typechecks in the background after each rebuild', () => {
  // A typecheck whose answers the test hands out one by one.
  function controlled() {
    const pending: ((output: string | undefined) => void)[] = []
    const run = (): Promise<{ run: TypecheckRun, output?: string | undefined }> => new Promise(resolve => pending.push(output => resolve({ run: RUN, output })))
    return { run, pending, answer: async (output: string | undefined) => {
      pending.shift()!(output)
      await Bun.sleep(0)
    } }
  }

  test('reports type errors when they appear, stays quiet while they do not change, and reports none once fixed', async () => {
    const tc = controlled()
    const reports: string[][] = []
    const dev = createDevTypecheck('/app', errors => reports.push(errors.map(formatTypecheckError)), tc.run)
    dev.schedule()
    await tc.answer(undefined)
    expect(reports).toEqual([])
    dev.schedule()
    await tc.answer('src/a.tsx(4,7): error TS2304: Cannot find name \'x\'.')
    dev.schedule()
    await tc.answer('src/a.tsx(4,7): error TS2304: Cannot find name \'x\'.')
    dev.schedule()
    await tc.answer(undefined)
    expect(reports).toEqual([['src/a.tsx:4:7: error: TS2304: Cannot find name \'x\'.'], []])
  })

  test('rebuilds during a run fold into one more run once it ends', async () => {
    const tc = controlled()
    const dev = createDevTypecheck('/app', () => {}, tc.run)
    dev.schedule()
    dev.schedule()
    dev.schedule()
    expect(tc.pending).toHaveLength(1)
    await tc.answer(undefined)
    expect(tc.pending).toHaveLength(1)
    await tc.answer(undefined)
    expect(tc.pending).toHaveLength(0)
  })

  test('a run that ends after dev stopped reports nothing', async () => {
    const tc = controlled()
    const reports: unknown[] = []
    const dev = createDevTypecheck('/app', errors => reports.push(errors), tc.run)
    dev.schedule()
    dev.stop()
    await tc.answer('src/a.tsx(4,7): error TS2304: Cannot find name \'x\'.')
    expect(reports).toEqual([])
  })
})

describe('#493 an open dev page shows the type errors in a badge', () => {
  // Runs the reload script prunelle dev injects in a page, with an event stream the test feeds.
  function devPage() {
    const window = new Window()
    const stream: { onmessage?: (event: { data: string }) => void } = {}
    const js = makeDevReloadAssets('/_pru').script.slice('<script>'.length, -'</script>'.length)
    const EventSourceStub = function () {
      return stream
    }
    new Function('EventSource', 'document', 'location', 'fetch', js)(EventSourceStub, window.document, { reload() {} }, () => {})
    return { document: window.document, send: (data: string) => stream.onmessage!({ data }) }
  }

  test('names the count and the first error, follows a change, and goes once none are left', () => {
    const page = devPage()
    page.send('types:{"count":2,"first":"src/a.tsx:4:7 Cannot find name \'x\'."}')
    expect(page.document.getElementById('pru-dev-types')!.textContent).toBe('2 type errors · src/a.tsx:4:7 Cannot find name \'x\'.')
    page.send('types:{"count":1,"first":"src/b.tsx:1:1 \';\' expected."}')
    expect(page.document.getElementById('pru-dev-types')!.textContent).toBe('1 type error · src/b.tsx:1:1 \';\' expected.')
    page.send('types:{"count":0}')
    expect(page.document.getElementById('pru-dev-types')).toBeNull()
  })

  test('a page that connects after the typecheck ended still hears its result', async () => {
    const hub = createReloadHub()
    const abort = new AbortController()
    try {
      hub.broadcast('types:{"count":1,"first":"src/a.tsx:4:7 x"}')
      hub.broadcast('reload')
      const reader = hub.events(new Request('http://localhost/_pru/dev-events', { signal: abort.signal })).body!.getReader()
      const decode = async () => new TextDecoder().decode((await reader.read()).value)
      expect(await decode() + await decode()).toBe(': connected\n\ndata: types:{"count":1,"first":"src/a.tsx:4:7 x"}\n\n')
    }
    finally {
      abort.abort()
      hub.close()
    }
  })
})

test('#493 the pages hear the count and the first error with its place, and a count of 0 once fixed', () => {
  const sent: string[] = []
  const report = reportTypeErrors(payload => sent.push(payload))
  report([{ file: 'src/a.tsx', line: 4, col: 7, message: 'Cannot find name \'x\'.' }, { message: 'Cannot find type definition file for \'bun\'.' }])
  report([{ message: 'Cannot find type definition file for \'bun\'.' }])
  report([])
  expect(sent).toEqual([
    'types:{"count":2,"first":"src/a.tsx:4:7 Cannot find name \'x\'."}',
    'types:{"count":1,"first":"Cannot find type definition file for \'bun\'."}',
    'types:{"count":0}',
  ])
})
