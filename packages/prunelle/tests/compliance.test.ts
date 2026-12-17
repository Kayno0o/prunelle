import { afterAll, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from '../src/build/index'
import { checkProject } from '../src/cli/check'
import { analyzeModule, checkCssCompliance, compileDom, compileSsr } from '../src/compiler/index'
import { shouldEmitWarning } from '../src/compiler/compliance'
import { contrastFindings, parseColor } from '../src/compiler/compliance-contrast'
import { createAppContext, runWithAppContext } from '../src/plugins/context'
import { createRequestConsent, normalizeConsentConfig, parseConsentCookie, serializeConsentCookie } from '../src/server/consent'
import { CookieStore } from '../src/server/cookies'
import { renderConsentBanner, renderConsentPreferences } from '../src/ssr/consent-banner'
import { testApp } from '../src/test/index'

const tempDirs: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

function allRulesOf(jsx: string, setup = ''): string[] {
  const code = `${setup}\nexport default function Page() { return ${jsx} }\n`
  return analyzeModule('Page.tsx', code).warnings.map(w => w.rule).filter((r): r is NonNullable<typeof r> => r !== undefined)
}

// The eco-design rules (rgesn/) are asserted in their own describe, so the other cases list only the rules they are about.
function rulesOf(jsx: string, setup = ''): string[] {
  return allRulesOf(jsx, setup).filter(rule => !rule.startsWith('rgesn/'))
}

function messagesOf(jsx: string, setup = ''): string[] {
  const code = `${setup}\nexport default function Page() { return ${jsx} }\n`
  return analyzeModule('Page.tsx', code).warnings.map(w => w.message)
}

// The fixtures below are pages with no <title>, which rgaa/page-title reports on its own (#335).
async function warningsBesidesTitle(dir: string): Promise<string[]> {
  return (await checkProject(dir, { skipTypecheck: true })).warnings.filter(w => !w.includes('[rgaa/page-title]'))
}

describe('RGAA static JSX compliance warnings (#3573)', () => {
  test('rgaa/img-alt flags <img> without alt and accepts alt="", dynamic alt, and spread', () => {
    expect(rulesOf('<img src="/hero.jpg" />')).toEqual(['rgaa/img-alt'])
    expect(messagesOf('<img src="/hero.jpg" />')[0]).toContain('[rgaa/img-alt]')
    expect(rulesOf('<img src="/hero.jpg" alt="Hero photo" />')).toEqual([])
    expect(rulesOf('<img src="/decorative.svg" alt="" />')).toEqual([])
    expect(rulesOf('<img src="/hero.jpg" alt={caption} />', 'const caption = "Hero"')).toEqual([])
    expect(rulesOf('<img src="/hero.jpg" {...props} />', 'const props = { alt: "x" }')).toEqual([])
  })

  test('rgaa/form-label flags unlabelled inputs, selects, and textareas', () => {
    expect(rulesOf('<input name="email" type="email" autocomplete="email" />')).toEqual(['rgaa/form-label'])
    expect(rulesOf('<select name="country" autocomplete="country-name"><option>FR</option></select>')).toEqual(['rgaa/form-label'])
    expect(rulesOf('<textarea name="bio" />')).toEqual(['rgaa/form-label'])

    // Exempt input types
    expect(rulesOf('<input type="hidden" name="csrf" value="1" />')).toEqual([])
    expect(rulesOf('<input type="submit" value="Send" />')).toEqual([])
    expect(rulesOf('<input type="reset" value="Reset" />')).toEqual([])
    expect(rulesOf('<input type="button" value="Click" />')).toEqual([])
    expect(rulesOf('<input type="image" src="/go.png" alt="Go" />')).toEqual([])

    // Accessible labelling patterns
    expect(rulesOf('<input name="q" aria-label="Search" />')).toEqual([])
    expect(rulesOf('<input name="q" aria-labelledby="search-heading" />')).toEqual([])
    expect(rulesOf('<input name="q" title="Search" />')).toEqual([])
    expect(rulesOf('<input {...fieldProps} />', 'const fieldProps = { name: "q" }')).toEqual([])
    expect(rulesOf('<label>Email <input name="email" type="email" autocomplete="email" /></label>')).toEqual([])
    expect(rulesOf('<><label for="email">Email</label><input id="email" name="email" autocomplete="email" /></>')).toEqual([])
    expect(rulesOf('<><label htmlFor={id}>Email</label><input id={id} name="email" autocomplete="email" /></>', 'const id = "f1"')).toEqual([])
    expect(rulesOf('<Field label="Email"><input name="email" autocomplete="email" /></Field>', 'const Field = (p: any) => <div>{p.children}</div>')).toEqual([])
  })

  test('rgaa/accessible-name flags empty or icon-only <button> and <a>', () => {
    expect(rulesOf('<button type="button"></button>')).toEqual(['rgaa/accessible-name'])
    expect(rulesOf('<a href="/home"></a>')).toEqual(['rgaa/accessible-name'])
    expect(rulesOf('<button type="button"><svg><path d="M0 0" /></svg></button>')).toEqual(['rgaa/accessible-name'])
    expect(rulesOf('<a href="/home"><img src="/logo.png" alt="" /></a>')).toEqual(['rgaa/accessible-name'])
    expect(rulesOf('<button type="button"><Icon /></button>', 'const Icon = () => <span />')).toEqual(['rgaa/accessible-name'])

    // Valid accessible names
    expect(rulesOf('<button type="button">Save</button>')).toEqual([])
    expect(rulesOf('<button type="button">{label}</button>', 'const label = "Save"')).toEqual([])
    expect(rulesOf('<button type="button" aria-label="Close"><svg /></button>')).toEqual([])
    expect(rulesOf('<a href="/home" title="Home"><svg /></a>')).toEqual([])
    expect(rulesOf('<a href="/home"><img src="/logo.png" alt="Acme home" /></a>')).toEqual([])
    expect(rulesOf('<button type="button"><svg><title>Close</title></svg></button>')).toEqual([])
    expect(rulesOf('<button type="button"><Icon label="Close" /></button>', 'const Icon = (p: any) => <span>{p.label}</span>')).toEqual([])
    expect(rulesOf('<button type="button" {...props}><svg /></button>', 'const props = { "aria-label": "Close" }')).toEqual([])
  })
})

describe('RGAA extended static JSX compliance warnings (#7)', () => {
  function rawRules(code: string): string[] {
    return analyzeModule('Page.tsx', code).warnings.map(w => w.rule).filter((r): r is NonNullable<typeof r> => r !== undefined)
  }

  test('rgaa/duplicate-id flags duplicate literal ids within one component and resets per component or exclusive branch', () => {
    expect(rulesOf('<div><section id="main">A</section><section id="main">B</section></div>')).toEqual(['rgaa/duplicate-id'])
    expect(messagesOf('<div><p id="dup">A</p><span id="dup">B</span></div>')[0]).toContain('[rgaa/duplicate-id]')
    expect(rulesOf('<div><p id={"same"}>A</p><p id={`same`}>B</p></div>')).toEqual(['rgaa/duplicate-id'])

    // Distinct ids, dynamic ids, empty ids, custom component props, and separate components are fine
    expect(rulesOf('<div><section id="a">A</section><section id="b">B</section></div>')).toEqual([])
    expect(rulesOf('<div><section id={x}>A</section><section id={x}>B</section></div>', 'const x = "dyn"')).toEqual([])
    expect(rulesOf('<div><Card id="1" /><Card id="1" /></div>', 'const Card = (_p: { id: string }) => <div />')).toEqual([])
    expect(rawRules(`
      export function First() { return <div id="shared">A</div> }
      export function Second() { return <div id="shared">B</div> }
    `)).toEqual([])
    expect(rawRules(`
      export default function Outer() {
        const Inner = () => <div id="panel">Inner</div>
        return <div id="panel"><Inner /></div>
      }
    `)).toEqual([])
    // Exclusive ternary and early-return branches do not falsely collide
    expect(rulesOf('<div>{ok ? <span id="status">Yes</span> : <span id="status">No</span>}</div>', 'const ok = true')).toEqual([])
    expect(rawRules(`
      export default function Page({ err }: { err?: string }) {
        if (err) return <main id="page"><h1>Error</h1></main>
        return <main id="page"><h1>Home</h1></main>
      }
    `)).toEqual([])

    // Silencing
    expect(rawRules(`
      export default function Page() {
        return <div><p id="dup">A</p>{/* prunelle-ignore rgaa/duplicate-id */}<p id="dup">B</p></div>
      }
    `)).toEqual([])
  })

  test('rgaa/positive-tabindex flags positive literal tabindex/tabIndex and allows 0, -1, and dynamic expressions', () => {
    expect(rulesOf('<div tabIndex={1}>Focus</div>')).toEqual(['rgaa/positive-tabindex'])
    expect(rulesOf('<div tabindex="2">Focus</div>')).toEqual(['rgaa/positive-tabindex'])
    expect(rulesOf('<div tabIndex={"3"}>Focus</div>')).toEqual(['rgaa/positive-tabindex'])
    expect(messagesOf('<div tabIndex={5}>Focus</div>')[0]).toContain('[rgaa/positive-tabindex]')

    expect(rulesOf('<div tabIndex={0}>OK</div>')).toEqual([])
    expect(rulesOf('<div tabIndex={-1}>OK</div>')).toEqual([])
    expect(rulesOf('<div tabindex="0">OK</div>')).toEqual([])
    expect(rulesOf('<div tabindex="-1">OK</div>')).toEqual([])
    expect(rulesOf('<div tabIndex={active ? 0 : -1}>OK</div>', 'const active = true')).toEqual([])

    expect(rawRules(`
      export default function Page() {
        return <div tabIndex={1}>Focus</div> // prunelle-ignore rgaa/positive-tabindex
      }
    `)).toEqual([])
  })

  test('rgaa/nested-control flags interactive elements nested inside <a>, <button>, or <summary>', () => {
    expect(rulesOf('<a href="/home"><button type="button">Go</button></a>')).toEqual(['rgaa/nested-control'])
    expect(rulesOf('<button type="button"><a href="/home">Go</a></button>')).toEqual(['rgaa/nested-control'])
    expect(rulesOf('<button type="button"><input aria-label="Name" /></button>')).toEqual(['rgaa/nested-control'])
    expect(rulesOf('<a href="/home"><select aria-label="Pick"><option>A</option></select></a>')).toEqual(['rgaa/nested-control'])
    expect(rulesOf('<details><summary><button type="button">Toggle</button></summary></details>')).toEqual(['rgaa/nested-control'])
    expect(rulesOf('<a href="/home"><div><textarea aria-label="Note" /></div></a>')).toEqual(['rgaa/nested-control'])
    expect(messagesOf('<a href="/home"><button type="button">Go</button></a>')[0]).toContain('[rgaa/nested-control]')

    // Sibling controls, hidden inputs, and non-interactive descendants are fine
    expect(rulesOf('<div><a href="/home">Home</a><button type="button">Go</button></div>')).toEqual([])
    expect(rulesOf('<button type="button"><input type="hidden" name="id" value="1" />Save</button>')).toEqual([])
    expect(rulesOf('<a href="/home"><span>Go</span></a>')).toEqual([])
    expect(rulesOf('<details><summary>More</summary><button type="button">Action</button></details>')).toEqual([])

    expect(rawRules(`
      export default function Page() {
        return <a href="/home">{/* prunelle-ignore rgaa/nested-control */}<button type="button">Go</button></a>
      }
    `)).toEqual([])
  })

  test('rgaa/link-as-button flags <a> with onClick and missing/empty href', () => {
    expect(rulesOf('<a onClick={() => {}}>Do thing</a>')).toEqual(['rgaa/link-as-button'])
    expect(rulesOf('<a href="" onClick={() => {}}>Do thing</a>')).toEqual(['rgaa/link-as-button'])
    expect(rulesOf('<a href="   " onClick={() => {}}>Do thing</a>')).toEqual(['rgaa/link-as-button'])
    expect(messagesOf('<a onClick={() => {}}>Do thing</a>')[0]).toContain('[rgaa/link-as-button]')

    // Valid links, buttons, and spreads
    expect(rulesOf('<a href="/next" onClick={() => {}}>Next</a>')).toEqual([])
    expect(rulesOf('<a href={url} onClick={() => {}}>Next</a>', 'const url = "/next"')).toEqual([])
    expect(rulesOf('<a {...props} onClick={() => {}}>Next</a>', 'const props = { href: "/next" }')).toEqual([])
    expect(rulesOf('<button type="button" onClick={() => {}}>Do thing</button>')).toEqual([])

    expect(rawRules(`
      export default function Page() {
        return <a onClick={() => {}}>Do thing</a> // prunelle-ignore rgaa/link-as-button
      }
    `)).toEqual([])
  })

  test('rgaa/unknown-role flags invalid or abstract WAI-ARIA roles and allows valid single/fallback roles', () => {
    expect(rulesOf('<div role="btn">Click</div>')).toEqual(['rgaa/unknown-role'])
    expect(rulesOf('<div role="widget">Abstract</div>')).toEqual(['rgaa/unknown-role'])
    expect(rulesOf('<div role="navigation bogus">Fallback</div>')).toEqual(['rgaa/unknown-role'])
    expect(rulesOf('<div role="">Empty</div>')).toEqual(['rgaa/unknown-role'])
    expect(messagesOf('<div role="btn">Click</div>')[0]).toContain('[rgaa/unknown-role]')

    expect(rulesOf('<div role="button" tabIndex={0}>Click</div>')).toEqual([])
    expect(rulesOf('<div role="presentation">Layout</div>')).toEqual([])
    expect(rulesOf('<div role="none">Layout</div>')).toEqual([])
    expect(rulesOf('<div role="doc-tip" />')).toEqual(['rgaa/unknown-role'])
    expect(rulesOf('<div role="switch button" tabIndex={0}>Fallback</div>')).toEqual([])
    expect(rulesOf('<div role="status">Saved</div>')).toEqual([])
    expect(rulesOf('<div role={dynamicRole}>Dyn</div>', 'const dynamicRole = "region"')).toEqual([])

    expect(rawRules(`
      export default function Page() {
        return <div role="btn">Click</div> // prunelle-ignore rgaa/unknown-role
      }
    `)).toEqual([])
  })

  test('rgaa/unknown-aria flags misspelled or non-standard aria-* attributes', () => {
    expect(rulesOf('<div aria-labeledby="title" />')).toEqual(['rgaa/unknown-aria'])
    expect(rulesOf('<div aria-foo="bar" />')).toEqual(['rgaa/unknown-aria'])
    expect(messagesOf('<div aria-labeledby="title" />')[0]).toContain('[rgaa/unknown-aria]')

    expect(rulesOf('<div aria-labelledby="title" aria-describedby="desc" aria-description="Details" />')).toEqual([])
    expect(rulesOf('<div aria-label="Menu" aria-controls="m1" aria-expanded={false} />')).toEqual([])

    expect(rawRules(`
      export default function Page() {
        return <div aria-labeledby="title" /> // prunelle-ignore rgaa/unknown-aria
      }
    `)).toEqual([])
  })

  test('rgaa/invalid-aria-value flags invalid literal values for boolean, tristate, enum, and numeric aria-* attrs', () => {
    expect(rulesOf('<div aria-hidden="yes" />')).toEqual(['rgaa/invalid-aria-value'])
    expect(rulesOf('<button type="button" aria-expanded="open">Menu</button>')).toEqual(['rgaa/invalid-aria-value'])
    expect(rulesOf('<div role="checkbox" tabIndex={0} aria-checked="partial" />')).toEqual(['rgaa/invalid-aria-value'])
    expect(rulesOf('<div aria-live="loud" />')).toEqual(['rgaa/invalid-aria-value'])
    expect(rulesOf('<div aria-orientation="diagonal" />')).toEqual(['rgaa/invalid-aria-value'])
    expect(rulesOf('<div aria-sort="up" />')).toEqual(['rgaa/invalid-aria-value'])
    expect(rulesOf('<a href="/" aria-current="yes">Home</a>')).toEqual(['rgaa/invalid-aria-value'])
    expect(rulesOf('<button type="button" aria-haspopup="popup">Open</button>')).toEqual(['rgaa/invalid-aria-value'])
    expect(rulesOf('<input aria-label="Email" aria-invalid="bad" />')).toEqual(['rgaa/invalid-aria-value'])
    expect(rulesOf('<input aria-label="City" aria-autocomplete="yes" />')).toEqual(['rgaa/invalid-aria-value'])
    expect(rulesOf('<div role="heading" aria-level="two">Title</div>')).toEqual(['rgaa/invalid-aria-value'])
    expect(rulesOf('<div role="slider" tabIndex={0} aria-valuenow="half" />')).toEqual(['rgaa/invalid-aria-value'])
    expect(messagesOf('<div aria-hidden="yes" />')[0]).toContain('[rgaa/invalid-aria-value]')

    // Valid literals, booleans, undefined, and dynamic expressions
    expect(rulesOf('<div aria-hidden={true} />')).toEqual([])
    expect(rulesOf('<div aria-hidden="false" />')).toEqual([])
    expect(rulesOf('<button type="button" aria-expanded={false}>Menu</button>')).toEqual([])
    expect(rulesOf('<div role="checkbox" tabIndex={0} aria-checked="mixed" />')).toEqual([])
    expect(rulesOf('<div aria-live="polite" aria-atomic={true} aria-relevant="additions text" />')).toEqual([])
    expect(rulesOf('<div aria-orientation="horizontal" aria-sort="ascending" />')).toEqual([])
    expect(rulesOf('<a href="/" aria-current="page">Home</a>')).toEqual([])
    expect(rulesOf('<a href="/" aria-current={false}>Home</a>')).toEqual([])
    expect(rulesOf('<button type="button" aria-haspopup="menu">Menu</button>')).toEqual([])
    expect(rulesOf('<input aria-label="Email" aria-invalid="spelling" aria-autocomplete="list" />')).toEqual([])
    expect(rulesOf('<div role="heading" aria-level={2} aria-posinset="1" aria-setsize={-1} />')).toEqual([])
    expect(rulesOf('<div role="slider" tabIndex={0} aria-valuemin={0} aria-valuemax="100" aria-valuenow="42.5" />')).toEqual([])
    expect(rulesOf('<div aria-hidden={isHidden} aria-live={mode} aria-level={undefined} />', 'const isHidden = true; const mode = "polite"')).toEqual([])

    expect(rawRules(`
      export default function Page() {
        return <div aria-live="loud" /> // prunelle-ignore rgaa/invalid-aria-value
      }
    `)).toEqual([])
  })

  test('rgaa/skipped-heading flags heading jumps > 1 level down while allowing jumps up and per-component reset', () => {
    expect(rulesOf('<main><h1>Title</h1><h3>Sub</h3></main>')).toEqual(['rgaa/skipped-heading'])
    expect(rulesOf('<main><h2>Section</h2><h4>Deep</h4></main>')).toEqual(['rgaa/skipped-heading'])
    expect(messagesOf('<main><h1>Title</h1><h3>Sub</h3></main>')[0]).toContain('[rgaa/skipped-heading]')

    // Continuous hierarchy, jumping back up, starting at h2/h3, and separate components are fine
    expect(rulesOf('<main><h1>Title</h1><h2>Sec</h2><h3>Sub</h3><h2>Sec 2</h2><h1>Other</h1></main>')).toEqual([])
    expect(rulesOf('<section><h3>Card title</h3></section>')).toEqual([])
    expect(rawRules(`
      export function Hero() { return <h1>Hero</h1> }
      export function Card() { return <h3>Card</h3> }
    `)).toEqual([])

    expect(rawRules(`
      export default function Page() {
        return <main><h1>Title</h1>{/* prunelle-ignore rgaa/skipped-heading */}<h3>Sub</h3></main>
      }
    `)).toEqual([])
  })

  test('rgaa/table-without-header flags data <table> without <th> unless presentational or dynamically supplied', () => {
    expect(rulesOf('<table><tbody><tr><td>A</td><td>B</td></tr></tbody></table>')).toEqual(['rgaa/table-without-header', 'rgaa/table-caption'])
    expect(rulesOf('<table><tbody><tr><td>{name}</td></tr></tbody></table>', 'const name = "Alice"')).toEqual(['rgaa/table-without-header', 'rgaa/table-caption'])
    expect(messagesOf('<table><tr><td>A</td></tr></table>')[0]).toContain('[rgaa/table-without-header]')

    // Valid headers, presentation/none roles, dynamic rows/children, and header components
    expect(rulesOf('<table><caption>People</caption><thead><tr><th>Name</th></tr></thead><tbody><tr><td>Alice</td></tr></tbody></table>')).toEqual([])
    expect(rulesOf('<table><caption>People</caption><tr><th scope="row">Name</th><td>Alice</td></tr></table>')).toEqual([])
    expect(rulesOf('<table role="presentation"><tr><td>A</td></tr></table>')).toEqual([])
    expect(rulesOf('<table role="none"><tr><td>A</td></tr></table>')).toEqual([])
    expect(rulesOf('<table>{children}</table>', 'const children = null')).toEqual([])
    expect(rulesOf('<table><TableHead /><tbody><tr><td>A</td></tr></tbody></table>', 'const TableHead = () => <thead />')).toEqual([])

    expect(rawRules(`
      export default function Page() {
        return <div>{/* prunelle-ignore rgaa/table-without-header */}<table><caption>A</caption><tr><td>A</td></tr></table></div>
      }
    `)).toEqual([])
  })

  test('rgaa/fieldset-without-legend flags <fieldset> without <legend> unless dynamically supplied', () => {
    expect(rulesOf('<fieldset><label>Name <input name="n" /></label></fieldset>')).toEqual(['rgaa/fieldset-without-legend'])
    expect(rulesOf('<fieldset><label>{lbl} <input name="n" /></label></fieldset>', 'const lbl = "Name"')).toEqual(['rgaa/fieldset-without-legend'])
    expect(messagesOf('<fieldset><input aria-label="x" /></fieldset>')[0]).toContain('[rgaa/fieldset-without-legend]')

    expect(rulesOf('<fieldset><legend>Profile</legend><label>Name <input name="n" /></label></fieldset>')).toEqual([])
    expect(rulesOf('<fieldset>{title && <legend>{title}</legend>}<input aria-label="x" /></fieldset>', 'const title = "Profile"')).toEqual([])
    expect(rulesOf('<fieldset>{children}</fieldset>', 'const children = null')).toEqual([])
    expect(rulesOf('<fieldset><GroupLegend /><input aria-label="x" /></fieldset>', 'const GroupLegend = () => <legend>G</legend>')).toEqual([])

    expect(rawRules(`
      export default function Page() {
        return <fieldset><input aria-label="x" /></fieldset> // prunelle-ignore rgaa/fieldset-without-legend
      }
    `)).toEqual([])
  })

  test('rgaa/click-without-key flags onClick on non-interactive elements without keyboard handler', () => {
    expect(rulesOf('<div onClick={() => {}}>Click</div>')).toEqual(['rgaa/click-without-key'])
    expect(rulesOf('<span onClick={() => {}}>Click</span>')).toEqual(['rgaa/click-without-key'])
    expect(rulesOf('<li onClick={() => {}}>Item</li>')).toEqual(['rgaa/click-without-key'])
    expect(messagesOf('<div onClick={() => {}}>Click</div>')[0]).toContain('[rgaa/click-without-key]')

    // Keyboard handler, native interactive elements, presentational roles, and spreads are fine
    expect(rulesOf('<div role="button" tabIndex={0} onClick={() => {}} onKeyDown={() => {}}>Click</div>')).toEqual([])
    expect(rulesOf('<div onClick={() => {}} onKeyUp={() => {}}>Click</div>')).toEqual([])
    expect(rulesOf('<div role="presentation" onClick={() => {}}>Backdrop</div>')).toEqual([])
    expect(rulesOf('<div role="none" onClick={() => {}}>Backdrop</div>')).toEqual([])
    expect(rulesOf('<div {...props} onClick={() => {}}>Click</div>', 'const props = {}')).toEqual([])
    expect(rulesOf('<button type="button" onClick={() => {}}>Click</button>')).toEqual([])
    expect(rulesOf('<a href="/x" onClick={() => {}}>Go</a>')).toEqual([])
    expect(rulesOf('<dialog onClick={() => {}}>Modal</dialog>')).toEqual([])
    expect(rulesOf('<summary onClick={() => {}}>More</summary>')).toEqual([])

    expect(rawRules(`
      export default function Page() {
        return <div onClick={() => {}}>Click</div> // prunelle-ignore rgaa/click-without-key
      }
    `)).toEqual([])
  })

  test('rgaa/autofocus flags autofocus/autoFocus unless explicitly false', () => {
    expect(rulesOf('<input aria-label="Search" autoFocus />')).toEqual(['rgaa/autofocus'])
    expect(rulesOf('<input aria-label="Search" autofocus />')).toEqual(['rgaa/autofocus'])
    expect(rulesOf('<input aria-label="Search" autoFocus={true} />')).toEqual(['rgaa/autofocus'])
    expect(messagesOf('<input aria-label="Search" autoFocus />')[0]).toContain('[rgaa/autofocus]')

    expect(rulesOf('<input aria-label="Search" autoFocus={false} />')).toEqual([])
    expect(rulesOf('<input aria-label="Search" autofocus={undefined} />')).toEqual([])
    expect(rulesOf('<input aria-label="Search" />')).toEqual([])

    expect(rawRules(`
      export default function Page() {
        return <input aria-label="Search" autoFocus /> // prunelle-ignore rgaa/autofocus
      }
    `)).toEqual([])
  })

  test('rgaa/meta-refresh flags <meta http-equiv="refresh"> case-insensitively', () => {
    expect(rulesOf('<meta http-equiv="refresh" content="5;url=/other" />')).toEqual(['rgaa/meta-refresh'])
    expect(rulesOf('<meta httpEquiv="Refresh" content="0;url=/other" />')).toEqual(['rgaa/meta-refresh'])
    expect(messagesOf('<meta http-equiv="refresh" content="5" />')[0]).toContain('[rgaa/meta-refresh]')

    expect(rulesOf('<meta http-equiv="Content-Type" content="text/html; charset=utf-8" />')).toEqual([])
    expect(rulesOf('<meta name="description" content="Hello" />')).toEqual([])

    expect(rawRules(`
      // prunelle-ignore-file rgaa/meta-refresh
      export default function Page() {
        return <meta http-equiv="refresh" content="5" />
      }
    `)).toEqual([])
  })

  test('compliance.ignore silences any of the new RGAA rules in prunelle check', async () => {
    const dir = makeTemp('prunelle-rgaa-ignore-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'prunelle.config.ts'), `
      export default {
        lang: 'en',
        compliance: {
          legalNotice: false,
          ignore: ['rgaa/autofocus', 'rgaa/positive-tabindex', 'rgaa/click-without-key', 'rgaa/page-title'],
        },
      }
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      export default function Home() {
        return (
          <main>
            <input aria-label="Search" autoFocus tabIndex={2} />
            <div onClick={() => {}}>Box</div>
          </main>
        )
      }
    `)
    const res = await checkProject(dir, { skipTypecheck: true })
    expect(res.ok).toBe(true)
    expect(res.warnings).toEqual([])
  })
})

describe('RGPD third-party URL warnings in TSX and CSS (#3573)', () => {
  test('flags external script, stylesheet/preload/preconnect/dns-prefetch link, and iframe unless inside <ConsentGate>', () => {
    expect(rulesOf('<script src="https://cdn.example.com/analytics.js" />')).toEqual(['rgpd/third-party-url'])
    expect(rulesOf('<script src="//cdn.example.com/analytics.js" />')).toEqual(['rgpd/third-party-url'])
    expect(rulesOf('<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter" />')).toEqual(['rgpd/third-party-url'])
    expect(rulesOf('<link rel="preconnect" href="https://fonts.gstatic.com" />')).toEqual(['rgpd/third-party-url'])
    expect(rulesOf('<link rel="preload" href="https://cdn.example.com/font.woff2" />')).toEqual(['rgpd/third-party-url'])
    expect(rulesOf('<link rel="dns-prefetch" href="https://stats.example.com" />')).toEqual(['rgpd/third-party-url'])
    expect(rulesOf('<iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ" title="Video" />')).toEqual(['rgpd/third-party-url'])

    // Same-origin / localhost / non-fetch link rels are fine
    expect(rulesOf('<script src="/_pru/app.js" />')).toEqual([])
    expect(rulesOf('<script src="http://localhost:3000/dev.js" />')).toEqual([])
    expect(rulesOf('<script src="http://127.0.0.1:4000/dev.js" />')).toEqual([])
    expect(rulesOf('<link rel="canonical" href="https://other.example.com/page" />')).toEqual([])

    // Wrapped inside <ConsentGate> (direct, aliased, and namespaced)
    expect(rulesOf(
      '<ConsentGate category="media"><iframe src="https://www.youtube.com/embed/abc" title="Video" /></ConsentGate>',
      'import { ConsentGate } from "prunelle"',
    )).toEqual([])
    expect(rulesOf(
      '<Gate category="analytics"><script src="https://cdn.example.com/a.js" /></Gate>',
      'import { ConsentGate as Gate } from "prunelle"',
    )).toEqual([])
    expect(rulesOf(
      '<prunelle.ConsentGate category="analytics"><script src="https://cdn.example.com/a.js" /></prunelle.ConsentGate>',
      'import * as prunelle from "prunelle"',
    )).toEqual([])
  })

  test('flags posters, tracks, SVG hrefs, inline styles, prefetch and manifest links, and URLs built by an expression', () => {
    const third = (jsx: string, setup = '') => messagesOf(jsx, setup).filter(m => m.startsWith('[rgpd/third-party-url]')).map(m => m.slice(0, m.indexOf('> in ') + 1))
    expect(third('<video poster="https://cdn.example.com/poster.jpg" />')).toEqual(['[rgpd/third-party-url] <video poster="https://cdn.example.com/poster.jpg">'])
    expect(third('<track src="https://cdn.example.com/subs.vtt" />')).toEqual(['[rgpd/third-party-url] <track src="https://cdn.example.com/subs.vtt">'])
    expect(third('<svg><image href="https://cdn.example.com/a.png" /></svg>')).toEqual(['[rgpd/third-party-url] <image href="https://cdn.example.com/a.png">'])
    expect(third('<svg><use xlink:href="https://cdn.example.com/s.svg#i" /></svg>')).toEqual(['[rgpd/third-party-url] <use xlink:href="https://cdn.example.com/s.svg#i">'])
    expect(third('<div style="background: url(https://cdn.example.com/bg.png)" />')).toEqual(['[rgpd/third-party-url] <div style="https://cdn.example.com/bg.png">'])
    expect(third('<div style={{ backgroundImage: \'url("https://cdn.example.com/bg.png")\' }} />')).toEqual(['[rgpd/third-party-url] <div style="https://cdn.example.com/bg.png">'])
    expect(third('<link rel="prefetch" href="https://cdn.example.com/next.js" />')).toEqual(['[rgpd/third-party-url] <link href="https://cdn.example.com/next.js">'])
    expect(third('<link rel="manifest" href="https://cdn.example.com/app.webmanifest" />')).toEqual(['[rgpd/third-party-url] <link href="https://cdn.example.com/app.webmanifest">'])
    expect(third('<img alt="" src={`https://cdn.example.com/${id}.png`} />', 'const id = 1')).toEqual(['[rgpd/third-party-url] <img src="https://cdn.example.com/">'])
    expect(third('<img alt="" src={big ? \'/a.png\' : \'https://cdn.example.com/b.png\'} />', 'const big = true')).toEqual(['[rgpd/third-party-url] <img src="https://cdn.example.com/b.png">'])
    expect(third('<img alt="" src={url ?? \'https://cdn.example.com/b.png\'} />', 'const url = undefined')).toEqual(['[rgpd/third-party-url] <img src="https://cdn.example.com/b.png">'])

    expect(third('<img alt="" srcset="https://a.example.com/1.png 1x, https://b.example.com/2.png 2x" />')).toEqual([
      '[rgpd/third-party-url] <img srcset="https://a.example.com/1.png">',
      '[rgpd/third-party-url] <img srcset="https://b.example.com/2.png">',
    ])
    expect(third('<img alt="" srcset="https://a.example.com/1.png 1x, https://a.example.com/2.png 2x" />')).toEqual([
      '[rgpd/third-party-url] <img srcset="https://a.example.com/1.png">',
    ])

    expect(third('<svg><use href="#icon" /></svg>')).toEqual([])
    expect(third('<img alt="" src={`${base}/a.png`} />', 'const base = "/x"')).toEqual(['[rgpd/third-party-url] <img src={...}>'])
    expect(third('<div style={{ width: 10 }} />')).toEqual([])
  })

  test('#210 flags external URLs across all quasis of template literals in style and srcset', () => {
    const third = (jsx: string, setup = '') => messagesOf(jsx, setup).filter(m => m.startsWith('[rgpd/third-party-url]')).map(m => m.slice(0, m.indexOf('> in ') + 1))
    const setup = 'const id = 1, c = "red", a = "/a.png", b = "hero", host = "example.org"'
    expect(third('<div style={`background: url(https://cdn.example.com/${id}.png)`} />', setup)).toEqual([
      '[rgpd/third-party-url] <div style="https://cdn.example.com/">',
    ])
    expect(third('<div style={{ backgroundImage: `url(https://cdn.example.com/${id}.png)` }} />', setup)).toEqual([
      '[rgpd/third-party-url] <div style="https://cdn.example.com/">',
    ])
    expect(third('<div style={`color: ${c}; background: url(https://cdn.example.com/bg.png)`} />', setup)).toEqual([
      '[rgpd/third-party-url] <div style="https://cdn.example.com/bg.png">',
    ])
    expect(third('<img alt="" srcset={`${a} 1x, https://cdn.example.com/${b}.png 2x`} />', setup)).toEqual([
      '[rgpd/third-party-url] <img srcset="https://cdn.example.com/">',
    ])
    // A dynamic host has no origin to name, so it is reported as a URL prunelle cannot read
    expect(third('<img alt="" src={`https://${host}/a.png`} />', setup)).toEqual(['[rgpd/third-party-url] <img src={...}>'])
  })

  test('#315 a URL the source does not show on a loading element, and a literal URL given to a component, are reported', () => {
    const third = (jsx: string, setup = '') => messagesOf(jsx, setup).filter(m => m.startsWith('[rgpd/third-party-url]')).map(m => m.slice(0, m.indexOf('> in ') + 1))
    const post = 'const post = { cover: "/a.png" }, id = 1, cond = true'
    expect(third('<img alt="" src={post.cover} />', post)).toEqual(['[rgpd/third-party-url] <img src={...}>'])
    expect(third('<script src={getUrl()} />', 'const getUrl = () => "/a.js"')).toEqual(['[rgpd/third-party-url] <script src={...}>'])
    expect(third('<link rel="stylesheet" href={css} />', 'let css = "/a.css"')).toEqual(['[rgpd/third-party-url] <link href={...}>'])
    expect(third('<img alt="" src={cond ? post.cover : "/b.png"} />', post)).toEqual(['[rgpd/third-party-url] <img src={...}>'])
    expect(messagesOf('<img alt="" width="1" height="1" src={post.cover} />', post)[0]).toBe('[rgpd/third-party-url] <img src={...}> in Page.tsx loads a URL prunelle cannot read, which may be another site\'s: self-host it (e.g. the fonts key of prunelle.config.ts or public/) or wrap it in <ConsentGate category="...">, or add // prunelle-ignore rgpd/third-party-url when it always stays on this site.')

    // A path on this site, a literal, a gate, an ignore, and an element that loads nothing stay silent
    expect(third('<img alt="" src={`/img/${id}.png`} />', post)).toEqual([])
    expect(third('<img alt="" src={`img/${id}.png`} />', post)).toEqual([])
    expect(third('<img alt="" src={cond ? "/a.png" : "/b.png"} />', post)).toEqual([])
    expect(third('<a href={post.cover}>Open</a>', post)).toEqual([])
    expect(third('<link rel="canonical" href={post.cover} />', post)).toEqual([])
    expect(third('<ConsentGate category="media"><img alt="" src={post.cover} /></ConsentGate>', `${post}\nimport { ConsentGate } from "prunelle"`)).toEqual([])
    expect(third('<div>{/* prunelle-ignore rgpd/third-party-url */}<img alt="" src={post.cover} /></div>', post)).toEqual([])

    // A literal URL in a component's src, href or url prop; a link component only takes the visitor away
    const comps = 'import { Video, Embed, Link } from "./ui"'
    expect(third('<Video src="https://cdn.example.com/a.mp4" />', comps)).toEqual(['[rgpd/third-party-url] <Video src="https://cdn.example.com/a.mp4">'])
    expect(third('<Embed url="https://www.youtube.com/embed/abc" />', comps)).toEqual(['[rgpd/third-party-url] <Embed url="https://www.youtube.com/embed/abc">'])
    expect(third('<Embed href="//cdn.example.com/x" />', comps)).toEqual(['[rgpd/third-party-url] <Embed href="//cdn.example.com/x">'])
    expect(third('<Link href="https://github.com/kaynooo">Code</Link>', comps)).toEqual([])
    expect(third('<Video src="/a.mp4" />', comps)).toEqual([])
    expect(third('<Video src={post.cover} />', `${comps}\n${post}`)).toEqual([])
    expect(third('<Video src="http://localhost:3000/a.mp4" />', comps)).toEqual([])
    expect(third('<ConsentGate category="media"><Video src="https://cdn.example.com/a.mp4" /></ConsentGate>', `${comps}\nimport { ConsentGate } from "prunelle"`)).toEqual([])
    expect(messagesOf('<Video src="https://cdn.example.com/a.mp4" />', comps)[0]).toBe('[rgpd/third-party-url] <Video src="https://cdn.example.com/a.mp4"> in Page.tsx gives a third-party URL to a component that may load it without consent: self-host it (e.g. the fonts key of prunelle.config.ts or public/) or wrap it in <ConsentGate category="...">.')
  })

  test('#582 resolves local const URL bindings in the same function or module', () => {
    const third = (code: string) => analyzeModule('Page.tsx', code).warnings
      .filter(w => w.rule === 'rgpd/third-party-url')
      .map(w => w.message.slice(0, w.message.indexOf('> in ') + 1))

    // 1. Root-relative template literal in local const stays silent
    expect(third(`
      export default function Page({ id }: { id: string }) {
        const src = \`/img/\${id}.png\`
        return <img alt="" src={src} />
      }
    `)).toEqual([])

    // 2. Module-level const string literal stays silent
    expect(third(`
      const HERO = '/img/hero.png'
      export default function Page() {
        return <img alt="" src={HERO} />
      }
    `)).toEqual([])

    // 3. Literal external URL bound to a local const is reported with its URL, not opaque {...}
    expect(third(`
      export default function Page() {
        const cdn = 'https://cdn.example.com/a.png'
        return <img alt="" src={cdn} />
      }
    `)).toEqual(['[rgpd/third-party-url] <img src="https://cdn.example.com/a.png">'])

    // 4. Reassigned let still warns as unreadable {...}
    expect(third(`
      export default function Page({ other }: { other: string }) {
        let src = '/img/safe.png'
        src = other
        return <img alt="" src={src} />
      }
    `)).toEqual(['[rgpd/third-party-url] <img src={...}>'])

    // 5. Parameter shadowing a module-level const still warns as unreadable {...}
    expect(third(`
      const href = '/styles/app.css'
      export default function Page({ href }: { href: string }) {
        return <link rel="stylesheet" href={href} />
      }
    `)).toEqual(['[rgpd/third-party-url] <link href={...}>'])
  })

  test('a <ConsentGate category="essential"> does not count as a gate, since it always renders', () => {
    const setup = 'import { ConsentGate } from "prunelle"'
    expect(rulesOf('<ConsentGate category="essential"><iframe src="https://www.youtube.com/embed/abc" title="Video" /></ConsentGate>', setup)).toEqual(['rgpd/third-party-url'])
    expect(rulesOf('<ConsentGate category="media"><iframe src="https://www.youtube.com/embed/abc" title="Video" /></ConsentGate>', setup)).toEqual([])
  })

  test('prunelle check reads stylesheets under public/ for third-party URLs', async () => {
    const dir = makeTemp('prunelle-public-css-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'public/css'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <p>Hi</p> }\n')
    writeFileSync(join(dir, 'public/css/site.css'), 'body { background: url("https://cdn.example.com/bg.png"); }\n')
    const res = await checkProject(dir, { skipTypecheck: true })
    expect(res.warnings.filter(w => w.includes('[rgpd/third-party-url]'))).toEqual([
      'public/css/site.css:1:25: warning: [rgpd/third-party-url] "https://cdn.example.com/bg.png" in public/css/site.css loads a third-party resource without consent: self-host it (e.g. the fonts key of prunelle.config.ts or public/) or gate it with <ConsentGate category="...">.',
    ])
  })

  test('flags third-party @import and url(...) in CSS while skipping comments, relative URLs, localhost, and site origin', () => {
    const css = [
      '/* @import url("https://ignored-comment.example.com/a.css"); */',
      '@import url("https://fonts.googleapis.com/css2?family=Inter");',
      'body { background: url("https://cdn.example.com/bg.png"); }',
      '.local { background: url("/img/bg.png"); }',
      '.dev { background: url("http://localhost:3000/bg.png"); }',
      '.own { background: url("https://my-site.fr/hero.webp"); }',
    ].join('\n')

    const warnings = checkCssCompliance('src/styles/app.css', css, undefined, 'https://my-site.fr')
    expect(warnings).toHaveLength(2)
    expect(warnings[0]).toContain('src/styles/app.css:2:')
    expect(warnings[0]).toContain('[rgpd/third-party-url]')
    expect(warnings[0]).toContain('fonts.googleapis.com')
    expect(warnings[1]).toContain('src/styles/app.css:3:')
    expect(warnings[1]).toContain('cdn.example.com')

    // Per-line and file-level CSS ignores
    const ignoredCss = [
      '/* prunelle-ignore rgpd/third-party-url */',
      '@import url("https://fonts.googleapis.com/css2?family=Inter");',
    ].join('\n')
    expect(checkCssCompliance('src/styles/app.css', ignoredCss)).toEqual([])
  })
})

describe('Silencing comments and project-level checks (LCEN, RGAA publicBody, site origin) (#3573)', () => {
  test('supports // prunelle-ignore <rule>, /* prunelle-ignore <rule> */, and prunelle-ignore-file (explicit rule required)', () => {
    const lineIgnored = [
      'export default function Page() {',
      '  return <div>',
      '    {/* prunelle-ignore rgaa/img-alt */}',
      '    <img src="/a.png" width="10" height="10" />',
      '    <img src="/b.png" width="10" height="10" />',
      '  </div>',
      '}',
    ].join('\n')
    const lineWarnings = analyzeModule('Page.tsx', lineIgnored).warnings
    expect(lineWarnings).toHaveLength(1)
    expect(lineWarnings[0]!.rule).toBe('rgaa/img-alt')

    const sameLineIgnored = [
      'export default function Page() {',
      '  return <img src="/a.png" width="10" height="10" /> // prunelle-ignore rgaa/img-alt',
      '}',
    ].join('\n')
    expect(analyzeModule('Page.tsx', sameLineIgnored).warnings).toEqual([])

    const fileIgnored = [
      '// prunelle-ignore-file rgaa/img-alt',
      'export default function Page() {',
      '  return <><img src="/a.png" width="10" height="10" /><img src="/b.png" width="10" height="10" /></>',
      '}',
    ].join('\n')
    expect(analyzeModule('Page.tsx', fileIgnored).warnings).toEqual([])

    // Missing or wrong rule code does NOT silence
    const missingRule = [
      '// prunelle-ignore',
      'export default function Page() { return <img src="/a.png" width="10" height="10" /> }',
    ].join('\n')
    expect(analyzeModule('Page.tsx', missingRule).warnings).toHaveLength(1)

    const wrongRule = [
      '// prunelle-ignore rgaa/form-label',
      'export default function Page() { return <img src="/a.png" width="10" height="10" /> }',
    ].join('\n')
    expect(analyzeModule('Page.tsx', wrongRule).warnings).toHaveLength(1)
  })

  test('prunelle check and production prunelle build warn on lcen/legal-notice, rgaa/accessibility-statement, and CSS URLs, respecting config', async () => {
    const dir = makeTemp('prunelle-compliance-proj-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/styles'), { recursive: true })

    writeFileSync(join(dir, 'prunelle.config.ts'), `
      export default {
        lang: 'en',
        site: 'https://acme.fr',
        compliance: { publicBody: true },
      }
    `)
    writeFileSync(join(dir, 'src/styles/app.css'), `@import url("https://fonts.googleapis.com/css2?family=Inter");\n`)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import '../styles/app.css'
      export default function Home() {
        return (
          <main>
            <script src="https://acme.fr/own.js" />
            <img src="/banner.jpg" />
            <h1>Accueil</h1>
          </main>
        )
      }
    `)

    const res = await checkProject(dir, { skipTypecheck: true })
    expect(res.ok).toBe(true)
    expect(res.warnings.some(w => w.includes('[rgaa/img-alt]'))).toBe(true)
    expect(res.warnings.some(w => w.includes('[rgpd/third-party-url]') && w.includes('fonts.googleapis.com'))).toBe(true)
    // Same-origin `site` script is NOT flagged
    expect(res.warnings.some(w => w.includes('acme.fr/own.js'))).toBe(false)
    expect(res.warnings.some(w => w.includes('[lcen/legal-notice]'))).toBe(true)
    expect(res.warnings.some(w => w.includes('[rgaa/accessibility-statement]'))).toBe(true)

    // Production build emits compliance warnings; dev build skips project-level LCEN/RGAA route warnings
    const capturedProd: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => { capturedProd.push(args.map(String).join(' ')) }
    try {
      await build({ root: dir })
    }
    finally {
      console.warn = origWarn
    }
    expect(capturedProd.some(w => w.includes('[lcen/legal-notice]'))).toBe(true)
    expect(capturedProd.some(w => w.includes('[rgaa/accessibility-statement]'))).toBe(true)
    expect(capturedProd.some(w => w.includes('[rgpd/third-party-url]'))).toBe(true)

    const capturedDev: string[] = []
    console.warn = (...args: unknown[]) => { capturedDev.push(args.map(String).join(' ')) }
    try {
      await build({ root: dir, dev: true })
    }
    finally {
      console.warn = origWarn
    }
    expect(capturedDev.some(w => w.includes('[lcen/legal-notice]'))).toBe(false)

    // Adding legal + accessibility routes and ignoring rgaa/img-alt & rgpd/third-party-url clears all warnings
    const cleanDir = makeTemp('prunelle-compliance-clean-')
    mkdirSync(join(cleanDir, 'src/routes'), { recursive: true })
    mkdirSync(join(cleanDir, 'src/styles'), { recursive: true })
    writeFileSync(join(cleanDir, 'src/styles/app.css'), `@import url("https://fonts.googleapis.com/css2?family=Inter");\n`)
    writeFileSync(join(cleanDir, 'src/routes/index.tsx'), `
      import '../styles/app.css'
      export default function Home() {
        return <main><img src="/banner.jpg" width="1200" height="400" /><h1>Accueil</h1></main>
      }
    `)
    writeFileSync(join(cleanDir, 'src/routes/mentions-legales.tsx'), 'export default function Mentions() { return <h1>Mentions</h1> }\n')
    writeFileSync(join(cleanDir, 'src/routes/accessibilite.tsx'), 'export default function A11y() { return <h1>Accessibilité</h1> }\n')
    writeFileSync(join(cleanDir, 'prunelle.config.ts'), `
      export default {
        lang: 'en',
        site: 'https://acme.fr',
        compliance: { publicBody: true, ignore: ['rgaa/img-alt', 'rgpd/third-party-url', 'rgaa/page-title'] },
      }
    `)
    const clean = await checkProject(cleanDir, { skipTypecheck: true })
    expect(clean.ok).toBe(true)
    expect(clean.warnings).toEqual([])
  })

  test('API-only apps and compliance.legalNotice: false / custom path do not warn on lcen/legal-notice', async () => {
    const apiDir = makeTemp('prunelle-compliance-api-')
    mkdirSync(join(apiDir, 'src/routes/api'), { recursive: true })
    writeFileSync(join(apiDir, 'src/routes/api/health.ts'), 'export function GET() { return Response.json({ ok: true }) }\n')
    const apiCheck = await checkProject(apiDir, { skipTypecheck: true })
    expect(apiCheck.warnings).toEqual([])

    const customDir = makeTemp('prunelle-compliance-custom-legal-')
    mkdirSync(join(customDir, 'src/routes/info'), { recursive: true })
    writeFileSync(join(customDir, 'prunelle.config.ts'), `export default { lang: 'en', compliance: { legalNotice: '/info/legal-notice' } }\n`)
    writeFileSync(join(customDir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Hi</h1> }\n')
    writeFileSync(join(customDir, 'src/routes/info/legal-notice.tsx'), 'export default function Legal() { return <h1>Legal</h1> }\n')
    expect(await warningsBesidesTitle(customDir)).toEqual([])

    const disabledDir = makeTemp('prunelle-compliance-no-legal-')
    mkdirSync(join(disabledDir, 'src/routes'), { recursive: true })
    writeFileSync(join(disabledDir, 'prunelle.config.ts'), `export default { lang: 'en', compliance: { legalNotice: false } }\n`)
    writeFileSync(join(disabledDir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Hi</h1> }\n')
    expect(await warningsBesidesTitle(disabledDir)).toEqual([])
  })

  test('warns on a legal notice route that still holds a "[to fill in" placeholder, naming its line', async () => {
    const legal = (body: string) => `export default function Legal() {\n  return (\n    <section>\n      <h1>Legal Notice</h1>\n      ${body}\n    </section>\n  )\n}\n`
    const project = async (config: string, file: string, body: string) => {
      const dir = makeTemp('prunelle-compliance-legal-placeholder-')
      mkdirSync(join(dir, 'src/routes/info'), { recursive: true })
      writeFileSync(join(dir, 'prunelle.config.ts'), config || `export default { lang: 'en' }\n`)
      writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Hi</h1> }\n')
      writeFileSync(join(dir, 'src/routes', file), legal(body))
      return warningsBesidesTitle(dir)
    }

    const unfilled = await project('', 'legal.tsx', '<p>Host: [to fill in: the host\'s name, address and phone number]</p>')
    expect(unfilled).toHaveLength(1)
    expect(unfilled[0]).toContain('src/routes/legal.tsx:5:')
    expect(unfilled[0]).toContain('[lcen/legal-notice]')
    expect(unfilled[0]).toContain('[to fill in')

    expect(await project('', 'legal.tsx', '<p>Host: OVH SAS, 2 rue Kellermann, 59100 Roubaix, 1007</p>')).toEqual([])
    expect(await project(`export default { lang: 'en', compliance: { legalNotice: '/info/legal-notice' } }\n`, 'info/legal-notice.tsx', '<p>[to fill in: publisher]</p>')).toHaveLength(1)
    expect(await project(`export default { lang: 'en', compliance: { legalNotice: false } }\n`, 'legal.tsx', '<p>[to fill in: publisher]</p>')).toEqual([])
    // Another page quoting the marker is not the legal notice.
    expect(await project('', 'info/help.tsx', '<p>[to fill in: anything]</p>')).toHaveLength(1)
  })

  test('warns on a form collecting an email or phone number while the app has no privacy notice route', async () => {
    const project = async (config: string, files: Record<string, string>) => {
      const dir = makeTemp('prunelle-compliance-privacy-')
      writeFileSync(join(dir, 'prunelle.config.ts'), config || `export default { lang: 'en' }\n`)
      const all: Record<string, string> = { 'src/routes/legal.tsx': 'export default function Legal() { return <h1>Legal</h1> }\n', ...files }
      for (const [file, code] of Object.entries(all)) {
        mkdirSync(join(dir, file, '..'), { recursive: true })
        writeFileSync(join(dir, file), code)
      }
      return warningsBesidesTitle(dir)
    }
    const form = (input: string) => `export default function Page() {\n  return (\n    <form method="post">\n      <label>Field ${input}</label>\n    </form>\n  )\n}\n`
    const privacy = 'export default function Privacy() { return <h1>Privacy</h1> }\n'

    const email = await project('', { 'src/routes/signup.tsx': form('<input name="email" type="email" autocomplete="email" required />') })
    expect(email).toHaveLength(1)
    expect(email[0]).toContain('src/routes/signup.tsx:4:')
    expect(email[0]).toContain('[rgpd/privacy-notice]')

    expect(await project('', { 'src/routes/contact.tsx': form('<input name="mobile" type="tel" autocomplete="tel" />') })).toHaveLength(1)
    expect(await project('', { 'src/routes/index.tsx': 'export default function Home() { return <h1>Hi</h1> }\n', 'src/components/Newsletter.tsx': form('<input type="email" name="address" autocomplete="email" />') })).toHaveLength(1)
    expect(await project('', { 'src/routes/search.tsx': form('<input type="search" name="q" />') })).toEqual([])
    expect(await project('', { 'src/routes/signup.tsx': form('<input type="email" name="email" autocomplete="email" />'), 'src/routes/privacy.tsx': privacy })).toEqual([])
    expect(await project('', { 'src/routes/signup.tsx': form('<input type="email" name="email" autocomplete="email" />'), 'src/routes/confidentialite.tsx': privacy })).toEqual([])
    expect(await project(`export default { lang: 'en', compliance: { privacyNotice: '/info/donnees' } }\n`, { 'src/routes/signup.tsx': form('<input type="email" name="email" autocomplete="email" />'), 'src/routes/info/donnees.tsx': privacy })).toEqual([])
    expect(await project(`export default { lang: 'en', compliance: { privacyNotice: '/info/donnees' } }\n`, { 'src/routes/signup.tsx': form('<input type="email" name="email" autocomplete="email" />'), 'src/routes/privacy.tsx': privacy })).toHaveLength(1)
    expect(await project(`export default { lang: 'en', compliance: { privacyNotice: false } }\n`, { 'src/routes/signup.tsx': form('<input type="email" name="email" autocomplete="email" />') })).toEqual([])

    const unfilled = await project('', { 'src/routes/privacy.tsx': 'export default function Privacy() {\n  return <p>Write to [to fill in: a contact email].</p>\n}\n' })
    expect(unfilled).toHaveLength(1)
    expect(unfilled[0]).toContain('src/routes/privacy.tsx:2:')
    expect(unfilled[0]).toContain('[rgpd/privacy-notice] The privacy notice still holds')
    expect(await project(`export default { lang: 'en', compliance: { privacyNotice: false } }\n`, { 'src/routes/privacy.tsx': 'export default function Privacy() { return <p>[to fill in: contact]</p> }\n' })).toEqual([])
  })

  test('#211 rgpd/privacy-notice and placeholder warnings honor prunelle-ignore, skip comments, and use AST for personal-data inputs', async () => {
    const quiet = makeTemp('prunelle-211-quiet-')
    mkdirSync(join(quiet, 'src/routes'), { recursive: true })
    writeFileSync(join(quiet, 'prunelle.config.ts'), `export default { lang: 'en' }\n`)
    writeFileSync(join(quiet, 'src/routes/mentions-legales.tsx'), [
      '// [to fill in comment only]',
      'export default function Legal() {',
      '  return <main>{/* [to fill in jsx comment] */}<p>Acme SAS</p>{/* prunelle-ignore lcen/legal-notice */}<p>[to fill in ignored]</p></main>',
      '}',
    ].join('\n'))
    writeFileSync(join(quiet, 'src/routes/contact.tsx'), [
      'export default function Contact() {',
      '  return (',
      '    <main>',
      '      {/* <input type="email" /> */}',
      '      {/* prunelle-ignore rgpd/privacy-notice */}',
      '      <label>Email <input type="email" autocomplete="email" /></label>',
      '    </main>',
      '  )',
      '}',
    ].join('\n'))
    const quietRes = await checkProject(quiet, { skipTypecheck: true })
    expect(quietRes.warnings.filter(w => w.includes('[rgpd/privacy-notice]') || w.includes('[lcen/legal-notice]'))).toEqual([])

    const arrowDir = makeTemp('prunelle-211-arrow-')
    mkdirSync(join(arrowDir, 'src/routes'), { recursive: true })
    writeFileSync(join(arrowDir, 'prunelle.config.ts'), `export default { lang: 'en', compliance: { legalNotice: false } }\n`)
    writeFileSync(join(arrowDir, 'src/routes/arrow.tsx'), [
      'export default function Arrow() {',
      '  const set = (_v: string) => {}',
      '  return <label>Email <input onInput={e => set(e.currentTarget.value)} type="email" autocomplete="email" /></label>',
      '}',
    ].join('\n'))
    const arrowRes = await checkProject(arrowDir, { skipTypecheck: true })
    expect(arrowRes.warnings.filter(w => w.includes('[rgpd/privacy-notice]'))).toHaveLength(1)

    const exprDir = makeTemp('prunelle-211-expr-')
    mkdirSync(join(exprDir, 'src/routes'), { recursive: true })
    writeFileSync(join(exprDir, 'prunelle.config.ts'), `export default { lang: 'en', compliance: { legalNotice: false } }\n`)
    writeFileSync(join(exprDir, 'src/routes/expr.tsx'), `export default function Expr() { return <label>Email <input type={'email'} autocomplete="email" /></label> }\n`)
    const exprRes = await checkProject(exprDir, { skipTypecheck: true })
    expect(exprRes.warnings.filter(w => w.includes('[rgpd/privacy-notice]'))).toHaveLength(1)

    const realPh = makeTemp('prunelle-211-ph-')
    mkdirSync(join(realPh, 'src/routes'), { recursive: true })
    writeFileSync(join(realPh, 'prunelle.config.ts'), `export default { lang: 'en' }\n`)
    writeFileSync(join(realPh, 'src/routes/mentions-legales.tsx'), [
      '// [to fill in comment]',
      'export default function Legal() {',
      '  return <main><p>[to fill in company]</p></main>',
      '}',
    ].join('\n'))
    const phRes = await checkProject(realPh, { skipTypecheck: true })
    const phWarnings = phRes.warnings.filter(w => w.includes('[lcen/legal-notice]'))
    expect(phWarnings).toHaveLength(1)
    expect(phWarnings[0]).toContain('src/routes/mentions-legales.tsx:3:')
  })
})

describe('One-declaration CNIL/RGPD consent gating (#3573)', () => {
  test('<ConsentGate> is refused inside interactive islands at compile time', () => {
    const code = `
      import { ConsentGate, signal } from 'prunelle'
      export default function Island() {
        const n = signal(0)
        return <button type="button" onClick={() => n.value++}><ConsentGate category="analytics"><span>{n.value}</span></ConsentGate></button>
      }
    `
    expect(() => compileSsr('Island.tsx', code)).toThrow(/<ConsentGate> in an island/)
    expect(() => compileDom('Island.tsx', code)).toThrow(/<ConsentGate> in an island/)
  })

  test('gates non-essential cookies and <ConsentGate> with 0 KB browser JS, CSRF-protected POST /_pru/consent (HTML form + JSON)', async () => {
    const dir = makeTemp('prunelle-consent-e2e-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })

    writeFileSync(join(dir, 'prunelle.config.ts'), `
      export default {
        lang: 'en',
        consent: {
          categories: { analytics: 'Audience measurement', media: 'External video embeds' },
        },
        compliance: { legalNotice: false },
      }
    `)

    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import type { PageProps, RouteContext } from 'prunelle'
      import { ConsentGate } from 'prunelle'

      export function load(ctx: RouteContext) {
        ctx.cookies.set('session_id', 'essential-ok', { category: 'essential', purpose: 'Keeps you signed in.' })
        ctx.cookies.set('ga_id', 'GA-123', { category: 'analytics', purpose: 'Counts visits.' })
        ctx.cookies.set('yt_pref', 'hd', { category: 'media', purpose: 'Keeps the video quality.' })
        return {
          decided: ctx.consent.decided,
          categories: [...ctx.consent.categories],
          all: ctx.consent.all(),
        }
      }

      export default function Home({ data }: PageProps<typeof load>) {
        return (
          <main>
            <p id="state">{JSON.stringify(data)}</p>
            <ConsentGate category="analytics" fallback={<p id="analytics-fallback">Analytics disabled</p>}>
              <script src="https://stats.example.com/tracker.js" />
            </ConsentGate>
            <ConsentGate category="media" fallback={<p id="media-fallback">Media blocked</p>}>
              <iframe src="https://video.example.com/embed/1" title="Demo video" />
            </ConsentGate>
          </main>
        )
      }
    `)

    // Verify zero compliance warnings (third-party tags are inside <ConsentGate>)
    expect(await warningsBesidesTitle(dir)).toEqual([])

    const app = await testApp({ root: dir })
    // 0 KB browser JS shipped for <ConsentGate>!
    expect(app.manifest!.runtimeScript).toBeUndefined()

    // 1. Before consent: essential cookie works, analytics & media cookies refused, fallbacks rendered
    const initial = await app.get('/')
    expect(initial.status).toBe(200)
    const initialHtml = await initial.text()
    expect(initialHtml).toContain('Analytics disabled')
    expect(initialHtml).toContain('Media blocked')
    expect(initialHtml).not.toContain('stats.example.com')
    expect(initialHtml).not.toContain('video.example.com')
    expect(app.cookies.get('session_id')).toBe('essential-ok')
    expect(app.cookies.get('ga_id')).toBeUndefined()
    expect(app.cookies.get('yt_pref')).toBeUndefined()

    // 2. GET /_pru/consent returns 405 Allow: POST
    const wrongMethod = await app.get('/_pru/consent')
    expect(wrongMethod.status).toBe(405)
    expect(wrongMethod.headers.get('allow')).toContain('POST')

    // 3. Cross-site POST /_pru/consent is rejected with 403 CSRF
    const csrfRes = await app.fetch(new Request('http://localhost/_pru/consent', {
      method: 'POST',
      headers: { 'origin': 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ acceptAll: true }),
    }))
    expect(csrfRes.status).toBe(403)

    // 4. Zero-JS HTML form POST granting only analytics (granular checkbox) -> 303 redirect to Referer
    const formBody = new URLSearchParams({ analytics: 'on' })
    const formRes = await app.fetch(new Request('http://localhost/_pru/consent', {
      method: 'POST',
      headers: {
        'origin': 'http://localhost',
        'referer': 'http://localhost/?from=banner',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: formBody,
    }))
    expect(formRes.status).toBe(303)
    expect(formRes.headers.get('location')).toBe('/?from=banner')
    const setCookie = formRes.headers.get('set-cookie') ?? ''
    expect(setCookie).toMatch(/pru_consent=v2%3A\d+%3A%3Aanalytics;/)
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('SameSite=Lax')
    expect(setCookie).toContain('Max-Age=15552000')

    // 5. After granting analytics only: ga_id cookie + analytics script active; media still blocked
    const afterAnalytics = await app.get('/')
    const analyticsHtml = await afterAnalytics.text()
    expect(analyticsHtml).toContain('https://stats.example.com/tracker.js')
    expect(analyticsHtml).not.toContain('Analytics disabled')
    expect(analyticsHtml).toContain('Media blocked')
    expect(analyticsHtml).not.toContain('video.example.com')
    expect(app.cookies.get('ga_id')).toBe('GA-123')
    expect(app.cookies.get('yt_pref')).toBeUndefined()

    // 6. JSON POST acceptAll -> 200 JSON + both categories active
    const acceptJson = await app.post('/_pru/consent', { acceptAll: true })
    expect(acceptJson.status).toBe(200)
    expect(await acceptJson.json()).toEqual({
      ok: true,
      decided: true,
      consent: { analytics: true, media: true },
    })

    const afterAll = await app.get('/')
    const allHtml = await afterAll.text()
    expect(allHtml).toContain('https://stats.example.com/tracker.js')
    expect(allHtml).toContain('https://video.example.com/embed/1')
    expect(app.cookies.get('yt_pref')).toBe('hd')

    // 7. HTML form POST reject-all -> revokes consent and blocks non-essential cookies & gates again
    app.clearCookies()
    const rejectBody = new URLSearchParams({ action: 'reject-all' })
    const rejectRes = await app.fetch(new Request('http://localhost/_pru/consent', {
      method: 'POST',
      headers: { 'origin': 'http://localhost', 'content-type': 'application/x-www-form-urlencoded' },
      body: rejectBody,
    }))
    expect(rejectRes.status).toBe(303)
    expect(app.cookies.get('pru_consent')).toMatch(/^v2:\d+::$/)

    const afterReject = await app.get('/')
    const rejectedHtml = await afterReject.text()
    expect(rejectedHtml).toContain('Analytics disabled')
    expect(rejectedHtml).toContain('Media blocked')
    expect(rejectedHtml).toContain('&quot;decided&quot;:true')
    expect(app.cookies.get('ga_id')).toBeUndefined()
    expect(app.cookies.get('yt_pref')).toBeUndefined()
  })
})

describe('#104 consent banner, stamped and versioned choice, retention and uncategorized cookies', () => {
  const config = normalizeConsentConfig({ categories: { analytics: 'Audience measurement', media: 'External video embeds' }, version: '2' })!
  const declared = config.categorySet
  const banner = '<section data-ui="consent" aria-labelledby="pru-consent-title"><h2 id="pru-consent-title" data-part="title">Cookies</h2>'
    + '<div data-part="body"><p>This site would like to set cookies for: Audience measurement, External video embeds. You can accept or refuse them, and change your mind at any time.</p><p><a href="/cookies">Cookie policy</a></p></div>'
    + '<form method="post" action="/_pru/consent" data-part="form"><div data-part="actions">'
    + '<button type="submit" name="action" value="reject-all" data-ui="button">Refuse all</button><button type="submit" name="action" value="accept-all" data-ui="button">Accept all</button></div>'
    + '<details data-part="details"><summary>Choose</summary><fieldset data-part="choices"><legend>Cookies by purpose</legend>'
    + '<label data-part="choice"><input type="checkbox" name="categories" value="analytics"> Audience measurement</label>'
    + '<label data-part="choice"><input type="checkbox" name="categories" value="media"> External video embeds</label></fieldset>'
    + '<button type="submit" name="action" value="save" data-ui="button">Save my choices</button></details></form></section>'

  test('the cookie keeps when the choice was made and under which policy version, and a new version asks again', () => {
    expect(serializeConsentCookie(new Set(['media', 'analytics']), config.categories, '2', new Date(1_764_400_000_500))).toBe('v2:1764400000:2:analytics,media')
    expect(parseConsentCookie('v2:1764400000:2:analytics,unknown', declared, '2')).toEqual({ decided: true, decidedAt: new Date(1_764_400_000_000), granted: new Set(['analytics']) })
    expect(parseConsentCookie('v2:1764400000:2:', declared, '2')).toEqual({ decided: true, decidedAt: new Date(1_764_400_000_000), granted: new Set() })

    const undecided = { decided: false, decidedAt: undefined, granted: new Set<string>() }
    expect(parseConsentCookie('v2:1764400000:1:analytics', declared, '2')).toEqual(undecided)
    expect(parseConsentCookie('v2:0:2:analytics', declared, '2')).toEqual(undecided)
    expect(parseConsentCookie('v2:soon:2:analytics', declared, '2')).toEqual(undecided)
    expect(parseConsentCookie('v2:1764400000:2', declared, '2')).toEqual(undecided)
    expect(parseConsentCookie('v3:1764400000:2:analytics', declared, '2')).toEqual(undecided)
    expect(parseConsentCookie(undefined, declared, '2')).toEqual(undecided)
    // A choice stored before the timestamp existed holds until the app sets a policy version.
    expect(parseConsentCookie('v1:analytics', declared)).toEqual({ decided: true, decidedAt: undefined, granted: new Set(['analytics']) })
    expect(parseConsentCookie('v1:analytics', declared, '2')).toEqual(undecided)

    expect(config.labels).toEqual({ analytics: 'Audience measurement', media: 'External video embeds' })
    expect(normalizeConsentConfig({ categories: ['analytics'] })!.labels).toEqual({ analytics: 'analytics' })
    expect(() => normalizeConsentConfig({ categories: ['analytics'], version: '2026:11' })).toThrow('prunelle: consent version "2026:11" must be 1 to 32 letters, digits, ".", "-" or "_", such as \'2026-11\' or \'3\'')
  })

  test('a choice older than consent.maxAge counts as no choice', () => {
    const maxAge = 1000
    const now = 2_000_000_000_000
    const at = (ageSeconds: number): string => `v2:${now / 1000 - ageSeconds}::analytics`
    expect(parseConsentCookie(at(999), declared, '', maxAge, now).decided).toBe(true)
    expect(parseConsentCookie(at(1000), declared, '', maxAge, now).decided).toBe(true)
    expect(parseConsentCookie(at(1001), declared, '', maxAge, now)).toEqual({ decided: false, decidedAt: undefined, granted: new Set() })
    expect(parseConsentCookie('v1:analytics', declared, '', maxAge, now).decided).toBe(true)

    const aged = createRequestConsent(`v2:${Math.floor(Date.now() / 1000) - 7200}::analytics`, normalizeConsentConfig({ categories: ['analytics'], maxAge: 3600 }))
    expect(aged.decided).toBe(false)
    expect(aged.has('analytics')).toBe(false)
    const fresh = createRequestConsent(`v2:${Math.floor(Date.now() / 1000) - 60}::analytics`, normalizeConsentConfig({ categories: ['analytics'], maxAge: 3600 }))
    expect(fresh.has('analytics')).toBe(true)
  })

  test('<ConsentBanner> asks until the visitor decides, and <ConsentPreferences> shows the choice in force', () => {
    expect(renderConsentBanner(createRequestConsent(undefined, config), { policyHref: '/cookies' })).toBe(banner)
    const recent = Math.floor(Date.now() / 1000) - 60
    expect(renderConsentBanner(createRequestConsent(`v2:${recent}:2:`, config), {})).toBe('')
    expect(renderConsentBanner(createRequestConsent(undefined, config), { title: 'Témoins', children: 'Texte', accept: 'Accepter', refuse: 'Refuser', choose: 'Choisir', save: 'Enregistrer', legend: 'Par usage' }))
      .toContain('<h2 id="pru-consent-title" data-part="title">Témoins</h2><div data-part="body">Texte</div>')
    expect(renderConsentBanner(undefined, {})).toBe('')

    expect(renderConsentPreferences(createRequestConsent(`v2:${recent}:2:media`, config), {})).toBe(
      '<form method="post" action="/_pru/consent" data-ui="consent" data-part="preferences"><fieldset data-part="choices"><legend>Cookies by purpose</legend>'
      + '<label data-part="choice"><input type="checkbox" name="categories" value="analytics"> Audience measurement</label>'
      + '<label data-part="choice"><input type="checkbox" name="categories" value="media" checked> External video embeds</label></fieldset>'
      + '<div data-part="actions"><button type="submit" name="action" value="save" data-ui="button">Save my choices</button>'
      + '<button type="submit" name="action" value="reject-all" data-ui="button">Refuse all</button><button type="submit" name="action" value="accept-all" data-ui="button">Accept all</button></div></form>',
    )

    expect(() => renderConsentBanner(createRequestConsent(undefined, undefined), {})).toThrow('prunelle: <ConsentBanner> has no consent category to ask about: declare them in prunelle.config.ts, such as consent: { categories: { analytics: \'Audience measurement\' } }.')
    expect(() => renderConsentPreferences(createRequestConsent(undefined, undefined), {})).toThrow('prunelle: <ConsentPreferences> has no consent category')
  })

  test('a page renders the banner until the form posts a choice, stamped with the time and policy version', async () => {
    const dir = makeTemp('prunelle-consent-banner-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'prunelle.config.ts'), `export default { lang: 'en', consent: { categories: { analytics: 'Audience measurement', media: 'External video embeds' }, version: '2' }, compliance: { legalNotice: false } }`)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import type { RouteContext } from 'prunelle'
      import { ConsentBanner } from 'prunelle'
      export function load(ctx: RouteContext) { return { at: ctx.consent.decidedAt?.toISOString() ?? 'none' } }
      export default function Home({ data }: { data: { at: string } }) { return <main><p id="at">{data.at}</p><ConsentBanner policyHref="/cookies" /></main> }
    `)
    writeFileSync(join(dir, 'src/routes/cookies.tsx'), `
      import { ConsentPreferences } from 'prunelle'
      export default function Cookies() { return <main><ConsentPreferences /></main> }
    `)
    const app = await testApp({ root: dir, autoPrerender: true })
    expect(app.manifest!.runtimeScript).toBeUndefined()
    // Each visitor sees their own choice, so the page is never prerendered once for all.
    expect(app.manifest!.routes.find(r => r.path === '/')?.cacheable).toBeUndefined()
    expect(app.manifest!.routes.find(r => r.path === '/cookies')?.cacheable).toBeUndefined()
    const first = await (await app.get('/')).text()
    expect(first).toContain(banner)
    expect(first).toContain('<p id="at">none</p>')

    setSystemTime(new Date(1_764_400_000_000))
    try {
      const saved = await app.fetch(new Request('http://localhost/_pru/consent', {
        method: 'POST',
        headers: { 'origin': 'http://localhost', 'referer': 'http://localhost/', 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams([['action', 'save'], ['categories', 'media']]),
      }))
      expect(saved.status).toBe(303)
      expect(app.cookies.get('pru_consent')).toBe('v2:1764400000:2:media')
      // Read at the time of the choice: the same cookie a year on is past consent.maxAge.
      const after = await (await app.get('/')).text()
      expect(after).not.toContain('data-ui="consent"')
      expect(after).toContain('<p id="at">2025-11-29T07:06:40.000Z</p>')
      expect(await (await app.get('/cookies')).text()).toContain('value="media" checked>')
    }
    finally {
      setSystemTime()
    }

    // A choice stored under an older policy version brings the banner back.
    const stale = await app.fetch(new Request('http://localhost/', { headers: { cookie: 'pru_consent=v2%3A1764400000%3A1%3Amedia' } }))
    expect(await stale.text()).toContain(banner)
  })

  test('<ConsentBanner>, <ConsentPreferences> and <CookieTable> are refused in an island and on a cached route', async () => {
    for (const tag of ['ConsentBanner', 'ConsentPreferences', 'CookieTable']) {
      const code = `
        import { ${tag}, signal } from 'prunelle'
        export default function Island() {
          const n = signal(0)
          return <div><button type="button" onClick={() => n.value++}>{n.value}</button><${tag} /></div>
        }
      `
      expect(() => compileSsr('Island.tsx', code)).toThrow(`<${tag}> in an island`)
    }
    const dir = makeTemp('prunelle-consent-cached-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'prunelle.config.ts'), `export default { lang: 'en', consent: { categories: ['analytics'] }, compliance: { legalNotice: false } }`)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `import { ConsentBanner } from 'prunelle'\nexport const cache = '1h'\nexport default function Home() { return <main><ConsentBanner /></main> }\n`)
    const checked = await checkProject(dir, { skipTypecheck: true })
    expect(checked.errors.some(e => e.includes('<ConsentBanner>'))).toBe(true)
  })

  test('prunelle check warns when consent.maxAge keeps a choice past 6 months', async () => {
    const warningsFor = async (consent: string, compliance = '{ legalNotice: false }') => {
      const dir = makeTemp('prunelle-consent-age-')
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'prunelle.config.ts'), `export default { lang: 'en', consent: ${consent}, compliance: ${compliance} }`)
      writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <p>home</p> }\n')
      return warningsBesidesTitle(dir)
    }
    expect(await warningsFor(`{ categories: ['analytics'], maxAge: 15552001 }`)).toEqual([
      'prunelle.config.ts:1:1: warning: [rgpd/consent-retention] consent.maxAge keeps the visitor\'s choice 180 days, past the 6 months the CNIL recommends before asking again: lower it to 15552000 (180 days) or remove it.',
    ])
    expect(await warningsFor(`{ categories: ['analytics'], maxAge: 31536000 }`)).toEqual([
      'prunelle.config.ts:1:1: warning: [rgpd/consent-retention] consent.maxAge keeps the visitor\'s choice 365 days, past the 6 months the CNIL recommends before asking again: lower it to 15552000 (180 days) or remove it.',
    ])
    expect(await warningsFor(`{ categories: ['analytics'], maxAge: 15552000 }`)).toEqual([])
    expect(await warningsFor(`{ categories: ['analytics'], maxAge: 31536000 }`, `{ legalNotice: false, ignore: ['rgpd/consent-retention'] }`)).toEqual([])
  })

  test('prunelle dev warns once per cookie set without a category, and never in production', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const appContext = (dev: boolean) => createAppContext({ root: '/app', outDir: '/app/dist', publicDir: '/app/dist/public', assetPrefix: '/_pru', dev })
      const setCookies = () => {
        const jar = new CookieStore(null, false, () => true)
        jar.set('pru_test_theme', 'dark')
        jar.set('pru_test_theme', 'light')
        jar.set('pru_test_sid', 'x', { category: 'essential' })
        jar.set('pru_test_ga', 'x', { category: 'analytics' })
      }
      runWithAppContext(appContext(false), setCookies)
      expect(warn).not.toHaveBeenCalled()
      runWithAppContext(appContext(true), setCookies)
      runWithAppContext(appContext(true), setCookies)
      expect(warn.mock.calls).toEqual([[
        'prunelle: cookie "pru_test_theme" was set without a category, so it counts as essential and is set without consent: pass { category: \'essential\' } when the site cannot work without it, or its consent category (such as \'analytics\') so it waits for the visitor\'s consent.',
      ]])
    }
    finally {
      warn.mockRestore()
    }
  })

  test('prunelle dev warns once per cookie whose category consent does not declare, or with no consent configured', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const dev = createAppContext({ root: '/app', outDir: '/app/dist', publicDir: '/app/dist/public', assetPrefix: '/_pru', dev: true })
      const declared = (category: string): boolean => category === 'analytics'
      runWithAppContext(dev, () => {
        for (let i = 0; i < 2; i++) {
          const jar = new CookieStore(null, false, declared, declared)
          jar.set('pru_typo_ga', 'x', { category: 'analytic' })
          jar.set('pru_declared_ga', 'x', { category: 'analytics' })
          const noConsent = new CookieStore(null, false, () => false, () => false)
          noConsent.set('pru_noconsent_ga', 'x', { category: 'analytics' })
        }
      })
      expect(warn.mock.calls).toEqual([
        ['prunelle: cookie "pru_typo_ga" was not set: its category "analytic" is not declared in consent.categories of prunelle.config.ts, so no visitor can ever grant it: fix the category name, or declare it there.'],
        ['prunelle: cookie "pru_noconsent_ga" was not set: its category "analytics" is not declared in consent.categories of prunelle.config.ts, so no visitor can ever grant it: fix the category name, or declare it there.'],
      ])
    }
    finally {
      warn.mockRestore()
    }
  })
})

test('the consent redirect stays on the site, from the form field and from the Referer (#3654)', async () => {
  const dir = makeTemp('prunelle-consent-redirect-')
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  writeFileSync(join(dir, 'prunelle.config.ts'), `export default { lang: 'en', consent: { categories: { analytics: 'Audience' } }, compliance: { legalNotice: false } }`)
  writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <p>home</p> }')
  const app = await testApp({ root: dir })
  const locationAfter = async (fields: Record<string, string>, referer: string): Promise<string | null> => {
    const res = await app.fetch(new Request('http://localhost/_pru/consent', {
      method: 'POST',
      headers: { 'origin': 'http://localhost', referer, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ action: 'reject-all', ...fields }),
    }))
    return res.headers.get('location')
  }

  expect(await locationAfter({ redirect: '/a' }, 'http://localhost/')).toBe('/a')
  expect(await locationAfter({ redirect: '/\\evil.example/x' }, 'http://localhost/')).toBe('/')
  expect(await locationAfter({ redirect: '//evil.example/x' }, 'http://localhost/')).toBe('/')
  expect(await locationAfter({ redirect: '/a\r\nset-cookie: x=1' }, 'http://localhost/')).toBe('/')
  expect(await locationAfter({ redirect: '/\t/evil.example/x' }, 'http://localhost/')).toBe('/')
  expect(await locationAfter({ redirect: '/a\\b' }, 'http://localhost/')).toBe('/')
  expect(await locationAfter({ redirect: ' /a ' }, 'http://localhost/')).toBe('/a')
  expect(await locationAfter({}, 'http://localhost/b?c=1')).toBe('/b?c=1')
  expect(await locationAfter({}, 'http://localhost//evil.example/x')).toBe('/')
  expect(await locationAfter({}, 'http://localhost/\\evil.example/x')).toBe('/')
})

describe('#115 RGAA checks: no warning on correct labels and decorative images, and the seven misses caught', () => {
  test('a Label component wraps its control, and for/id match on a static member path', () => {
    expect(rulesOf('<Label>Name <input name="n" /></Label>', `import { Label } from './ui'`)).toEqual([])
    expect(rulesOf('<ui.Label>Name <input name="n" /></ui.Label>', `import * as ui from './ui'`)).toEqual([])
    expect(rulesOf(`<><label for={ids.name}>Name</label><input id={ids.name} /></>`, `const ids = { name: 'n' }`)).toEqual([])
    expect(rulesOf(`<><label for={ids['name']}>Name</label><input id={ids['name']} /></>`, `const ids = { name: 'n' }`)).toEqual([])
    expect(rulesOf(`<><label for={ids.name}>Name</label><input id={ids.other} /></>`, `const ids = { name: 'n', other: 'o' }`)).toEqual(['rgaa/form-label'])
  })

  test('an image marked decorative with role="presentation" or aria-hidden needs no alt', () => {
    expect(rulesOf('<img src="/a.png" role="presentation" />')).toEqual([])
    expect(rulesOf('<img src="/a.png" role="none" />')).toEqual([])
    expect(rulesOf('<img src="/a.png" aria-hidden="true" />')).toEqual([])
    expect(rulesOf('<img src="/a.png" aria-hidden="false" />')).toEqual(['rgaa/img-alt'])
  })

  test('rgaa/role-without-focus flags an interactive role the keyboard cannot reach', () => {
    expect(rulesOf('<div role="button" onClick={go} onKeyDown={go}>Go</div>', 'const go = () => {}')).toEqual(['rgaa/role-without-focus'])
    expect(rulesOf('<div role="button" tabIndex={0} onClick={go} onKeyDown={go}>Go</div>', 'const go = () => {}')).toEqual([])
    expect(rulesOf('<span role="checkbox" tabindex="0" aria-checked="false">A</span>')).toEqual([])
    expect(rulesOf('<li role="option" aria-selected="false">A</li>')).toEqual([])
    expect(rulesOf('<button role="tab">A</button>')).toEqual([])
    expect(rulesOf('<div role="button" {...props}>Go</div>', 'const props = { tabIndex: 0 }')).toEqual([])
  })

  test('rgaa/mouse-only flags hover handlers with no focus pair', () => {
    expect(rulesOf('<div onMouseEnter={go}>Hover</div>', 'const go = () => {}')).toEqual(['rgaa/mouse-only'])
    expect(rulesOf('<div onMouseOver={go}>Hover</div>', 'const go = () => {}')).toEqual(['rgaa/mouse-only'])
    expect(rulesOf('<div onMouseLeave={go}>Hover</div>', 'const go = () => {}')).toEqual(['rgaa/mouse-only'])
    expect(rulesOf('<div onMouseOut={go}>Hover</div>', 'const go = () => {}')).toEqual(['rgaa/mouse-only'])
    expect(rulesOf('<button type="button" onMouseEnter={go} onFocus={undefined}>Hover</button>', 'const go = () => {}')).toEqual(['rgaa/mouse-only'])
    expect(rulesOf('<div onMouseEnter={go} onFocusIn={go}>Hover</div>', 'const go = () => {}')).toEqual([])
    expect(rulesOf('<button type="button" onMouseOver={go} onFocus={go}>Hover</button>', 'const go = () => {}')).toEqual([])
    expect(rulesOf('<div onMouseLeave={go} onFocusOut={go}>Hover</div>', 'const go = () => {}')).toEqual([])
    expect(rulesOf('<button type="button" onMouseOut={go} onBlur={go}>Hover</button>', 'const go = () => {}')).toEqual([])
    expect(rulesOf('<li role="option" aria-selected="false" onMouseEnter={go}>A</li>', 'const go = () => {}')).toEqual([])
  })

  test('rgaa/frame-title flags an iframe without a title', () => {
    expect(rulesOf('<iframe src="/embed" />')).toEqual(['rgaa/frame-title'])
    expect(rulesOf('<iframe src="/embed" title="" />')).toEqual(['rgaa/frame-title'])
    expect(rulesOf('<iframe src="/embed" title="Map of the shop" />')).toEqual([])
    expect(rulesOf('<iframe src="/embed" aria-hidden="true" />')).toEqual([])
  })

  test('rgaa/empty-heading flags a heading with nothing to read', () => {
    expect(rulesOf('<h2></h2>')).toEqual(['rgaa/empty-heading'])
    expect(rulesOf('<h2>  </h2>')).toEqual(['rgaa/empty-heading'])
    expect(rulesOf('<h2>{title}</h2>', `const title = 'A'`)).toEqual([])
    expect(rulesOf('<h2 aria-label="Results" />')).toEqual([])
  })

  test('rgaa/link-as-button flags a link to "#" or to javascript:', () => {
    expect(rulesOf('<a href="#">Top</a>')).toEqual(['rgaa/link-as-button'])
    expect(rulesOf('<a href="javascript:void(0)">Go</a>')).toEqual(['rgaa/link-as-button'])
    expect(rulesOf('<a href="#top">Top</a>')).toEqual([])
  })

  test('rgaa/accessible-name flags an svg role="img" with no name', () => {
    expect(rulesOf('<svg role="img" viewBox="0 0 1 1"><path d="M0 0" /></svg>')).toEqual(['rgaa/accessible-name'])
    expect(rulesOf('<svg role="img" aria-label="Logo" viewBox="0 0 1 1" />')).toEqual([])
    expect(rulesOf('<svg role="img" viewBox="0 0 1 1"><title>Logo</title></svg>')).toEqual([])
    expect(rulesOf('<svg aria-hidden="true" viewBox="0 0 1 1" />')).toEqual([])
    expect(rulesOf('<svg role="img" aria-hidden="true" viewBox="0 0 1 1" />')).toEqual([])
  })

  test('rgaa/autocomplete flags a personal-data field without autocomplete, naming the token', () => {
    expect(rulesOf('<label>Email <input type="email" name="mail" /></label>')).toEqual(['rgaa/autocomplete'])
    expect(messagesOf('<label>Email <input type="email" name="mail" /></label>')[0]).toContain('autocomplete="email"')
    expect(rulesOf('<label>Phone <input type="tel" name="n" /></label>')).toEqual(['rgaa/autocomplete'])
    expect(rulesOf('<label>Email <input name="email" /></label>')).toEqual(['rgaa/autocomplete'])
    expect(messagesOf('<label>Surname <input name="family-name" /></label>')[0]).toContain('autocomplete="family-name"')
    expect(rulesOf('<label>Email <input type="email" name="email" autocomplete="email" /></label>')).toEqual([])
    expect(rulesOf('<input type="hidden" name="email" value="a@b.c" />')).toEqual([])
    expect(rulesOf('<label>Query <input type="search" name="q" /></label>')).toEqual([])
    expect(messagesOf('<label>Country <select name="country"><option>FR</option></select></label>')[0]).toContain('autocomplete="country-name"')
  })
})

describe('#116 an unnamed ui Select is flagged', () => {
  const ui = `import { Field, Select } from '@prunellejs/ui'\nimport * as kit from '@prunellejs/ui'\nconst opts = [{ value: 'a', label: 'A' }]`
  test('a Select with no label, Field, id link or ariaLabel warns rgaa/form-label', () => {
    expect(rulesOf('<Select options={opts} />', ui)).toEqual(['rgaa/form-label'])
    expect(rulesOf('<kit.Select options={opts} />', ui)).toEqual(['rgaa/form-label'])
    expect(messagesOf('<Select options={opts} />', ui)[0]).toContain('pass ariaLabel="..."')
  })

  test('a Select named any of the usual ways passes', () => {
    expect(rulesOf('<Select ariaLabel="Plan" options={opts} />', ui)).toEqual([])
    expect(rulesOf('<Select aria-label="Plan" options={opts} />', ui)).toEqual([])
    expect(rulesOf('<Field id="plan" label="Plan"><Select options={opts} /></Field>', ui)).toEqual([])
    expect(rulesOf('<><label for="plan">Plan</label><Select id="plan" options={opts} /></>', ui)).toEqual([])
    expect(rulesOf('<><label for="plan">Plan</label><Select id="other" options={opts} /></>', ui)).toEqual(['rgaa/form-label'])
    expect(rulesOf('<Select {...props} options={opts} />', `${ui}\nconst props = { ariaLabel: 'Plan' }`)).toEqual([])
    expect(rulesOf('<Picker options={opts} />', `const Picker = (p: any) => <div />\nconst opts = []`)).toEqual([])
  })
})

describe('#121 eco-design (RGESN) checks', () => {
  const ecoRulesOf = (jsx: string, setup = ''): string[] => allRulesOf(jsx, setup).filter(rule => rule.startsWith('rgesn/'))

  test('rgesn/autoplay flags media that plays on its own and leaves an off or dynamic autoplay alone', () => {
    expect(ecoRulesOf('<video autoplay muted src="/a.mp4" />')).toEqual(['rgesn/autoplay'])
    expect(ecoRulesOf('<video autoPlay={true} src="/a.mp4" />')).toEqual(['rgesn/autoplay'])
    expect(ecoRulesOf('<audio autoplay src="/a.mp3" />')).toEqual(['rgesn/autoplay'])
    expect(ecoRulesOf('<video autoplay="autoplay" src="/a.mp4" />')).toEqual(['rgesn/autoplay'])
    expect(ecoRulesOf('<div>{/* prunelle-ignore rgesn/autoplay */}<video autoplay src="/a.mp4" /></div>')).toEqual([])
    expect(messagesOf('<video autoplay muted src="/a.mp4" />')).toEqual(['[rgesn/autoplay] <video autoplay> in Page.tsx downloads and plays its media before anyone asks for it: drop autoplay, let the visitor press play, and set preload="none" (or "metadata").'])
    expect(ecoRulesOf('<video autoplay={false} src="/a.mp4" />')).toEqual([])
    expect(ecoRulesOf('<video controls src="/a.mp4" />')).toEqual([])
  })

  test('rgesn/img-size flags an <img> missing width or height, spread or not given', () => {
    expect(ecoRulesOf('<img src="/a.png" alt="" width="10" height="10" />')).toEqual([])
    expect(ecoRulesOf('<img src="/a.png" alt="" />')).toEqual(['rgesn/img-size'])
    expect(ecoRulesOf('<img src="/a.png" alt="" width="10" />')).toEqual(['rgesn/img-size'])
    expect(ecoRulesOf('<img src="/a.png" alt="" height="10" />')).toEqual(['rgesn/img-size'])
    expect(ecoRulesOf('<img src="/a.png" aria-hidden="true" />')).toEqual(['rgesn/img-size'])
    expect(ecoRulesOf('<img {...props} />', 'const props = {}')).toEqual([])
  })

  test('rgesn/img-sizes flags a width srcset without sizes, on <img> and <source>', () => {
    expect(ecoRulesOf('<img src="/a.png" alt="" width="10" height="10" srcset="/a-480.png 480w, /a-960.png 960w" />')).toEqual(['rgesn/img-sizes'])
    expect(ecoRulesOf('<picture><source srcset="/a.avif 480w" type="image/avif" /><img src="/a.png" alt="" width="10" height="10" /></picture>')).toEqual(['rgesn/img-sizes'])
    expect(ecoRulesOf('<img src="/a.png" alt="" width="10" height="10" srcset="/a-480.png 480w" sizes="50vw" />')).toEqual([])
    expect(ecoRulesOf('<img src="/a.png" alt="" width="10" height="10" srcset="/a.png 1x, /a@2x.png 2x" />')).toEqual([])
    expect(ecoRulesOf('<img srcset="/a-480.png 480w, /a-960.png 960w" {...props} />', 'const props = { sizes: "50vw", width: 10, height: 10 }')).toEqual([])
  })

  test('#212 custom publicDir is scanned for public CSS third-party URLs and oversized files', async () => {
    const dir = makeTemp('prunelle-212-public-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'static/css'), { recursive: true })
    writeFileSync(join(dir, 'prunelle.config.ts'), `export default { lang: 'en', publicDir: 'static', compliance: { legalNotice: false } }\n`)
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <p>home</p> }\n')
    writeFileSync(join(dir, 'static/css/site.css'), 'body { background: url("https://cdn.example.com/bg.png"); }\n')
    writeFileSync(join(dir, 'static/heavy.bin'), Buffer.alloc(1_100_000))
    const res = await checkProject(dir, { skipTypecheck: true })
    expect(res.warnings.some(w => w.includes('[rgpd/third-party-url]') && w.includes('static/css/site.css'))).toBe(true)
    expect(res.warnings.some(w => w.includes('[rgesn/large-public-file]') && w.includes('static/heavy.bin'))).toBe(true)
  })

  test('rgesn/large-public-file flags a file in public/ past 1 MB, and an ignore silences it', async () => {
    const dir = makeTemp('prunelle-eco-public-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'public/media'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <p>home</p> }\n')
    writeFileSync(join(dir, 'public/photo.jpg'), new Uint8Array(2_000_000))
    writeFileSync(join(dir, 'public/media/clip.mp4'), new Uint8Array(10_000_000))
    writeFileSync(join(dir, 'public/logo.png'), new Uint8Array(100_000))
    writeFileSync(join(dir, 'public/edge.png'), new Uint8Array(1_000_000))
    writeFileSync(join(dir, 'prunelle.config.ts'), `export default { lang: 'en', compliance: { legalNotice: false } }`)
    expect(await warningsBesidesTitle(dir)).toEqual([
      'public/media/clip.mp4:1:1: warning: [rgesn/large-public-file] public/media/clip.mp4 weighs 10.0 MB and is served as is: compress it, resize an image with @prunellejs/images, or host a video on a streaming service behind <ConsentGate>.',
      'public/photo.jpg:1:1: warning: [rgesn/large-public-file] public/photo.jpg weighs 2.0 MB and is served as is: compress it, resize an image with @prunellejs/images, or host a video on a streaming service behind <ConsentGate>.',
    ])
    writeFileSync(join(dir, 'prunelle.config.ts'), `export default { lang: 'en', compliance: { legalNotice: false, ignore: ['rgesn/large-public-file'] } }`)
    expect(await warningsBesidesTitle(dir)).toEqual([])
  })
})

describe('#118 prunelle check warns when nothing sets the document language', () => {
  const warningsFor = async (config: string): Promise<string[]> => {
    const dir = makeTemp('prunelle-lang-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'prunelle.config.ts'), `export default ${config}`)
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <p>home</p> }\n')
    return warningsBesidesTitle(dir)
  }

  test('no lang and no i18n plugin warns rgaa/document-lang, naming the fix', async () => {
    expect(await warningsFor(`{ compliance: { legalNotice: false } }`)).toEqual([
      'prunelle.config.ts:1:1: warning: [rgaa/document-lang] No lang in prunelle.config.ts, so every page says <html lang="en"> and @prunellejs/ui speaks English: set lang: \'fr\' (or the language your pages are written in).',
    ])
  })

  test('a lang, the i18n plugin, or an ignore keeps it quiet', async () => {
    expect(await warningsFor(`{ lang: 'fr', compliance: { legalNotice: false } }`)).toEqual([])
    expect(await warningsFor(`{ plugins: [{ name: '@prunellejs/i18n' }], compliance: { legalNotice: false } }`)).toEqual([])
    expect(await warningsFor(`{ compliance: { legalNotice: false, ignore: ['rgaa/document-lang'] } }`)).toEqual([])
  })
})

describe('#202 rgpd/third-party-url with same-origin site URL preceding a third-party URL', () => {
  function emittedThirdParty(jsx: string, site: string, setup = ''): string[] {
    const code = `${setup}\nexport default function Page() { return ${jsx} }\n`
    return analyzeModule('Page.tsx', code).warnings
      .filter(w => w.rule === 'rgpd/third-party-url' && shouldEmitWarning(w, undefined, site))
      .map(w => w.message)
  }

  test('srcset, ternary src, and multi-url style still flag third-party URLs after a same-origin site URL', () => {
    const site = 'https://mysite.com'
    expect(emittedThirdParty('<img alt="" width="10" height="10" srcset="https://mysite.com/1x.png 1x, https://tracker.example/2x.png 2x" />', site))
      .toEqual([expect.stringContaining('https://tracker.example/2x.png')])

    expect(emittedThirdParty('<img alt="" width="10" height="10" src={cond ? "https://mysite.com/a.png" : "https://tracker.example/b.png"} />', site, 'const cond = true'))
      .toEqual([expect.stringContaining('https://tracker.example/b.png')])

    expect(emittedThirdParty('<div style="background-image: url(https://mysite.com/a.png), url(https://tracker.example/b.png)" />', site))
      .toEqual([expect.stringContaining('https://tracker.example/b.png')])
  })

  test('repeated URLs from the same third-party origin in one attribute emit a single warning', () => {
    const site = 'https://mysite.com'
    expect(emittedThirdParty('<img alt="" width="10" height="10" srcset="https://tracker.example/1x.png 1x, https://tracker.example/2x.png 2x" />', site))
      .toHaveLength(1)
  })
})

describe('#333 <CookieTable> lists every cookie the site sets, and prunelle check reports what it cannot read', () => {
  const head = (lang: 'fr' | 'en', caption = 'Cookies déposés par ce site') => lang === 'fr'
    ? `<table data-ui="table"><caption>${caption}</caption><thead><tr><th scope="col">Nom</th><th scope="col">Finalité</th><th scope="col">Catégorie</th><th scope="col">Durée de conservation</th></tr></thead><tbody>`
    : '<table data-ui="table"><caption>Cookies this site sets</caption><thead><tr><th scope="col">Name</th><th scope="col">Purpose</th><th scope="col">Category</th><th scope="col">Lifetime</th></tr></thead><tbody>'
  const row = (name: string, purpose: string, category: string, lifetime: string) => `<tr><td>${name}</td><td>${purpose}</td><td>${category}</td><td>${lifetime}</td></tr>`

  test('the kernel\'s, the plugins\' and the app\'s cookies, in the app\'s language, on a page that ships no script', async () => {
    const dir = makeTemp('prunelle-cookie-table-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'prunelle.config.ts'), `export default { lang: 'fr', consent: { categories: { analytics: 'Mesure d’audience' } }, compliance: { legalNotice: false } }`)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import type { RouteContext } from 'prunelle'
      export function load(ctx: RouteContext) {
        ctx.cookies.set('theme', 'dark', { category: 'essential', purpose: 'Garde le thème choisi.', maxAge: 60 * 60 * 24 * 365 })
        ctx.cookies.set('ab_test', 'b', { category: 'analytics' })
        return {}
      }
      export default function Home() { return <p>accueil</p> }
    `)
    writeFileSync(join(dir, 'src/routes/cookies.tsx'), `
      import { CookieTable } from 'prunelle'
      export default function Cookies() { return <main><CookieTable caption="Nos cookies" /></main> }
    `)
    const demo = { name: 'demo', cookies: [
      { name: 'demo_sid', purpose: { en: 'Keeps the demo open.', fr: 'Garde la démo ouverte.' }, category: 'essential', maxAge: 600 },
      { name: 'demo_pref', purpose: 'Garde la préférence.', category: 'essential', maxAge: 30 * 86400 },
      { name: 'demo_tab', purpose: 'Garde l’onglet ouvert.', category: 'essential' },
    ] }
    const sited = { name: 'sited', cookies: (app: { site: string | undefined }) => [{ name: `sited_${app.site === undefined ? 'local' : 'remote'}`, purpose: 'Compte.', category: 'essential', maxAge: 90 }] }
    const app = await testApp({ root: dir, plugins: [demo, sited] })
    const html = await (await app.get('/cookies')).text()
    // In French a number and its unit are joined by a no-break space (U+00A0): "6 mois", "30 jours", "1 an".
    expect(html).toContain(`<main>${head('fr', 'Nos cookies')}${[
      row('<code>pru_consent</code>', 'Garde vos choix de cookies, pour ne pas vous les redemander à chaque page.', 'Nécessaire', '6 mois'),
      row('<code>demo_sid</code>', 'Garde la démo ouverte.', 'Nécessaire', '10 minutes'),
      row('<code>demo_pref</code>', 'Garde la préférence.', 'Nécessaire', '30 jours'),
      row('<code>demo_tab</code>', 'Garde l’onglet ouvert.', 'Nécessaire', 'Session du navigateur'),
      row('<code>sited_local</code>', 'Compte.', 'Nécessaire', '90 secondes'),
      row('<code>theme</code>', 'Garde le thème choisi.', 'Nécessaire', '1 an'),
      row('<code>ab_test</code>', '[à compléter : finalité]', 'Mesure d’audience', 'Session du navigateur'),
    ].join('')}</tbody></table></main>`)
    expect(app.manifest!.runtimeScript).toBeUndefined()
  })

  test('the action error cookie is listed once the app has an action, and what cannot be read shows a placeholder', async () => {
    const dir = makeTemp('prunelle-cookie-table-en-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'prunelle.config.ts'), `export default { lang: 'en', compliance: { legalNotice: false } }`)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import type { RouteContext } from 'prunelle'
      import { CookieTable } from 'prunelle'
      export function load(ctx: RouteContext) {
        const name = ctx.url.searchParams.get('n') ?? 'x'
        const ttl = Number(ctx.url.searchParams.get('ttl'))
        ctx.cookies.set(name, '1', { category: 'essential', purpose: 'Picked by the visitor.' })
        ctx.cookies.set('pref', '1', { category: ctx.url.pathname, purpose: \`Keeps a preference.\`, maxAge: ttl })
        return {}
      }
      export default function Home() { return <main><CookieTable /></main> }
    `)
    const app = await testApp({ root: dir })
    expect(await (await app.get('/')).text()).toContain(`<main>${head('en')}${[
      row('[to fill in: name]', 'Picked by the visitor.', 'Essential', 'Browser session'),
      row('<code>pref</code>', 'Keeps a preference.', '[to fill in: category]', '[to fill in: lifetime]'),
    ].join('')}</tbody></table></main>`)

    writeFileSync(join(dir, 'src/routes/note.ts'), `import { action } from 'prunelle/server'\nexport const save = action(async () => ({ ok: true }))\n`)
    const withAction = await testApp({ root: dir })
    expect(await (await withAction.get('/')).text()).toContain(`${head('en')}${row('<code>__pru_action_err</code>', 'Shows the error of a form sent without JavaScript on the page it returns to.', 'Essential', '1 minute')}${row('[to fill in: name]', 'Picked by the visitor.', 'Essential', 'Browser session')}`)
  })

  test('prunelle check reports each cookie whose purpose, category or lifetime it cannot read', async () => {
    const theme = `  ctx.cookies.set('theme', 'dark', { category: 'essential', purpose: 'Keeps the chosen theme.', maxAge: 31536000 })`
    const warningsFor = async (cookies: readonly string[]) => {
      const dir = makeTemp('prunelle-cookie-purpose-')
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'prunelle.config.ts'), `export default { lang: 'en', compliance: { legalNotice: false } }`)
      writeFileSync(join(dir, 'src/routes/index.tsx'), [
        `import type { RouteContext } from 'prunelle'`,
        `export function load(ctx: RouteContext) {`,
        ...cookies,
        `  return {}`,
        `}`,
        `export default function Home() { return <main>home</main> }`,
        ``,
      ].join('\n'))
      return (await checkProject(dir, { skipTypecheck: true })).warnings.filter(w => w.includes('[rgpd/cookie-purpose]'))
    }
    const warning = (line: number, what: string) => `src/routes/index.tsx:${line}:3: warning: [rgpd/cookie-purpose] prunelle cannot read the ${what}, which a cookie policy must give, so <CookieTable> shows [to fill in] in its place: write it as a literal in the options of cookies.set, such as { purpose: 'Keeps the chosen theme.', maxAge: 31536000 }.`
    // A second call for the same cookie gives what the first one left out.
    const lang = [`  ctx.cookies.set('lang', 'fr', { category: 'essential', maxAge: Number(ctx.url.hash) })`, `  ctx.cookies.set('lang', 'en', { category: 'essential', purpose: 'Keeps the language.', maxAge: 31536000 })`]
    const seen = `  ctx.cookies.set('seen', '1', { category: 'essential', purpose: 'Hides the welcome note.', maxAge: Number(ctx.url.hash) })`
    const others = [
      `  ctx.cookies.set('bare', '1')`,
      `  ctx.cookies.set('spread', '1', { ...ctx.locals.cookieDefaults, purpose: 'Shared defaults.' })`,
      `  ctx.cookies.set('computed', '1', { [ctx.url.hash]: 1, purpose: 'Computed option.' })`,
      `  ctx.cookies.set('dated', '1', { category: 'essential', purpose: 'Ends on a date.', expires: new Date(2030, 0, 1) })`,
      `  const ids = new Map<string, string>()`,
      `  ids.set('k', 'v')`,
    ]
    expect(await warningsFor([theme, ...lang, seen, ...others])).toEqual([
      warning(6, 'lifetime of cookie "seen"'),
      warning(7, 'purpose of cookie "bare"'),
      warning(8, 'category and lifetime of cookie "spread"'),
      warning(9, 'category and lifetime of cookie "computed"'),
      warning(10, 'lifetime of cookie "dated"'),
    ])
    expect(await warningsFor([theme, `${seen} // prunelle-ignore rgpd/cookie-purpose`])).toEqual([])
    expect(await warningsFor([theme, `  ctx.cookies.set(ctx.url.hash, '1', { category: 'essential', purpose: 'Named at runtime.' })`])).toEqual([warning(4, 'name of a cookie')])
  })
})

describe('#335 RGAA checks on link text, captions, table titles, skip links and page titles', () => {
  test('rgaa/generic-link-text flags a link whose whole text says nothing of its target', () => {
    expect(rulesOf('<a href="/post/1">Lire la suite…</a>')).toEqual(['rgaa/generic-link-text'])
    expect(rulesOf('<a href="/post/1"><span>Click</span> here</a>')).toEqual(['rgaa/generic-link-text'])
    expect(rulesOf('<a href="/post/1">{"En savoir plus"} →</a>')).toEqual(['rgaa/generic-link-text'])
    expect(messagesOf('<a href="/post/1">ici</a>')[0]).toContain('aria-label that starts with "ici"')
    expect(rulesOf('<a href="/post/1">Lire la suite de « Bun 2 »</a>')).toEqual([])
    expect(rulesOf('<a href="/post/1" aria-label="Lire la suite de « Bun 2 »">Lire la suite</a>')).toEqual([])
    expect(rulesOf('<a href="/post/1">Lire la suite <Title /></a>', 'const Title = () => <span />')).toEqual([])
    expect(rulesOf('<a href="/post/1">{label}</a>', 'const label = String(Math.random())')).toEqual([])
    expect(rulesOf('<a href="/post/1">Lire la suite {label}</a>', 'const label = String(Math.random())')).toEqual([])
    expect(rulesOf('<a href="/post/1"><span>Lire</span>la suite</a>')).toEqual([])
    expect(rulesOf('<button type="button">ici</button>')).toEqual([])
  })

  test('rgaa/video-captions flags a video with sound and no caption track', () => {
    expect(rulesOf('<video src="/a.mp4" controls />')).toEqual(['rgaa/video-captions'])
    expect(rulesOf('<video src="/a.mp4" controls><track kind="descriptions" src="/a.vtt" /></video>')).toEqual(['rgaa/video-captions'])
    expect(rulesOf('<video src="/a.mp4" muted />')).toEqual([])
    expect(rulesOf('<video src="/a.mp4" muted controls />')).toEqual(['rgaa/video-captions'])
    expect(rulesOf('<video src="/a.mp4" controls><track kind="captions" src="/a.vtt" srclang="fr" /></video>')).toEqual([])
    expect(rulesOf('<video src="/a.mp4" controls><track kind="subtitles" src="/a.vtt" srclang="fr" /></video>')).toEqual([])
    expect(rulesOf('<video src="/a.mp4" controls><track kind={kind} src="/a.vtt" /></video>', 'const kind = String(Math.random())')).toEqual([])
    expect(rulesOf('<video src="/a.mp4" controls>{tracks}</video>', 'const tracks = null')).toEqual([])
    expect(rulesOf('<video src="/a.mp4" controls><track {...track} /></video>', 'const track = { kind: \'captions\' }')).toEqual([])
    expect(rulesOf('<video src="/a.mp4" controls aria-hidden="true" />')).toEqual([])
  })

  test('rgaa/table-caption flags a data table with no caption or label', () => {
    expect(rulesOf('<table><tr><th>Plan</th></tr></table>')).toEqual(['rgaa/table-caption'])
    expect(messagesOf('<table><tr><th>Plan</th></tr></table>')[0]).toContain('add a <caption>')
    expect(rulesOf('<table><caption>Plans</caption><tr><th>Plan</th></tr></table>')).toEqual([])
    expect(rulesOf('<table aria-labelledby="plans"><tr><th>Plan</th></tr></table>')).toEqual([])
    expect(rulesOf('<table role="presentation"><tr><td>a</td></tr></table>')).toEqual([])
    expect(rulesOf('<table><Caption /><tr><th>Plan</th></tr></table>', 'const Caption = () => <caption>Plans</caption>')).toEqual([])
  })

  const project = async (files: Record<string, string>, config = `{ lang: 'fr', compliance: { legalNotice: false, privacyNotice: false } }`): Promise<string[]> => {
    const dir = makeTemp('prunelle-rgaa-pages-')
    writeFileSync(join(dir, 'prunelle.config.ts'), `export default ${config}`)
    for (const [path, code] of Object.entries(files)) {
      mkdirSync(join(dir, path, '..'), { recursive: true })
      writeFileSync(join(dir, path), code)
    }
    return (await checkProject(dir, { skipTypecheck: true })).warnings.filter(w => w.includes('[rgaa/skip-link]') || w.includes('[rgaa/page-title]'))
  }
  const titled = `import { Head } from 'prunelle'\nexport default function Home() { return <><Head><title>Accueil</title></Head><p>home</p></> }\n`
  const layout = (body: string): string => `import { Head } from 'prunelle'\nexport default function Layout({ children }: { children: any }) {\n  return <>\n    <Head><title>Site</title></Head>\n    ${body}\n  </>\n}\n`

  test('rgaa/skip-link flags a layout repeating a header or a nav with no in-page link', async () => {
    expect(await project({ 'src/routes/_layout.tsx': layout('<header><a href="/">Site</a></header><main>{children}</main>'), 'src/routes/index.tsx': titled })).toEqual([
      'src/routes/_layout.tsx:5:1: warning: [rgaa/skip-link] src/routes/_layout.tsx repeats a header or a navigation on every page with no link to jump past it, which a keyboard user tabs through on each page: add <a href="#main" class="skip-link">Aller au contenu</a> as its first element and id="main" on <main>.',
    ])
    expect(await project({ 'src/routes/_layout.tsx': layout('<nav><a href="/">Site</a></nav><main>{children}</main>'), 'src/routes/index.tsx': titled })).toHaveLength(1)
    expect(await project({ 'src/routes/_layout.tsx': layout('<a href="#main">Aller au contenu</a><header><a href="/">Site</a></header><main id="main">{children}</main>'), 'src/routes/index.tsx': titled })).toEqual([])
    expect(await project({ 'src/routes/_layout.tsx': layout('<main>{children}</main><footer><a href="/legal">Mentions</a></footer>'), 'src/routes/index.tsx': titled })).toEqual([])
    expect(await project({ 'src/routes/_layout.tsx': layout('<a href="#">Top</a><header>Site</header><main>{children}</main>'), 'src/routes/index.tsx': titled })).toHaveLength(1)
  })

  test('a nested layout with a nav is covered by the skip link of a layout above it', async () => {
    const root = layout('<a href="#main">Aller au contenu</a><header>Site</header><main id="main">{children}</main>')
    const nested = `export default function Admin({ children }: { children: any }) { return <><nav><a href="/admin">Admin</a></nav>{children}</> }\n`
    expect(await project({ 'src/routes/_layout.tsx': root, 'src/routes/admin/_layout.tsx': nested, 'src/routes/admin/index.tsx': titled })).toEqual([])
    expect(await project({ 'src/routes/admin/_layout.tsx': nested, 'src/routes/admin/index.tsx': titled })).toHaveLength(1)
  })

  test('rgaa/page-title flags a page that neither it nor a layout gives a title', async () => {
    const bare = 'export default function About() { return <p>about</p> }\n'
    expect(await project({ 'src/routes/about.tsx': bare })).toEqual([
      'src/routes/about.tsx:1:1: warning: [rgaa/page-title] Route "/about" has no <title>, so a tab, a bookmark and a screen reader all name it by its URL: add <Head><title>...</title></Head> to src/routes/about.tsx, or a default one to its _layout.tsx.',
    ])
    expect(await project({ 'src/routes/about.tsx': `import { Head } from 'prunelle'\nexport default function About() { return <><Head><title></title></Head><p>about</p></> }\n` })).toHaveLength(1)
    expect(await project({ 'src/routes/about.tsx': `import { Head } from 'prunelle'\nexport default function About() { return <><Head><meta name="robots" content="noindex" /></Head><p>about</p></> }\n` })).toHaveLength(1)
    expect(await project({ 'src/routes/about.tsx': titled })).toEqual([])
    expect(await project({ 'src/routes/_layout.tsx': layout('<main>{children}</main>'), 'src/routes/about.tsx': bare })).toEqual([])
    expect(await project({ 'src/routes/about.tsx': `import { Head } from 'prunelle'\nconst t = 'About'\nexport default function About() { return <><Head><title>{t}</title></Head><p>about</p></> }\n` })).toEqual([])
    expect(await project({ 'src/routes/about.tsx': `import { Head } from 'prunelle'\nconst Meta = () => <title>About</title>\nexport default function About() { return <><Head><Meta /></Head><p>about</p></> }\n` })).toEqual([])
    expect(await project({ 'src/routes/about.tsx': `import { Head } from 'prunelle'\nconst meta = <title>About</title>\nexport default function About() { return <><Head>{meta}</Head><p>about</p></> }\n` })).toEqual([])
  })

  test('rgaa/page-title counts a title a component the page or its layout renders sets, and not one it only imports', async () => {
    const bare = 'export default function About() { return <p>about</p> }\n'
    const card = `import { Head } from 'prunelle'\nexport function Card() { return <Head><title>About</title></Head> }\n`
    const rendering = (from: string) => `import { Card } from '${from}'\nexport default function About() { return <Card /> }\n`
    expect(await project({ 'src/components/card.tsx': card, 'src/routes/about.tsx': rendering('../components/card') })).toEqual([])
    expect(await project({ 'src/components/card.tsx': card, 'src/routes/about.tsx': `import * as ui from '../components/card'\nexport default function About() { return <ui.Card /> }\n` })).toEqual([])
    expect(await project({
      'src/components/card.tsx': card,
      'src/components/header.tsx': `import { Card as Share } from './card'\nexport default function Header() { return <header><Share /></header> }\n`,
      'src/routes/about.tsx': `import Header from '../components/header'\nexport default function About() { return <Header /> }\n`,
    })).toEqual([])
    expect(await project({ 'src/components/card.tsx': card, 'src/routes/_layout.tsx': `import { Card } from '../components/card'\nexport default function Layout({ children }) { return <main><Card />{children}</main> }\n`, 'src/routes/about.tsx': bare })).toEqual([])
    // Imported, never rendered; and two components rendering each other, neither with a title.
    expect(await project({ 'src/components/card.tsx': card, 'src/routes/about.tsx': `import { Card } from '../components/card'\nconsole.log(Card)\n${bare}` })).toHaveLength(1)
    expect(await project({
      'src/components/a.tsx': `import { B } from './b'\nexport function A() { return <B /> }\n`,
      'src/components/b.tsx': `import { A } from './a'\nexport function B() { return <p><A /></p> }\n`,
      'src/routes/about.tsx': rendering('../components/a').replaceAll('Card', 'A'),
    })).toHaveLength(1)
  })

  test('rgaa/page-title is left to @prunellejs/seo when it is there, and silenced like the other rules', async () => {
    const bare = 'export default function About() { return <p>about</p> }\n'
    expect(await project({ 'src/routes/about.tsx': bare }, `{ lang: 'fr', plugins: [{ name: '@prunellejs/seo' }], compliance: { legalNotice: false, privacyNotice: false } }`)).toEqual([])
    expect(await project({ 'src/routes/about.tsx': bare }, `{ lang: 'fr', compliance: { legalNotice: false, privacyNotice: false, ignore: ['rgaa/page-title'] } }`)).toEqual([])
    expect(await project({ 'src/routes/about.tsx': `// prunelle-ignore-file rgaa/page-title\n${bare}` })).toEqual([])
  })
})

describe('#336 rgaa/contrast reads the colours of the app\'s own stylesheets', () => {
  const failing = (css: string): string[] => contrastFindings(css).map(f => f.message.slice(0, f.message.indexOf(', under')))

  test('a rule setting both colours under 4.5:1 warns with its ratio, floored', () => {
    expect(contrastFindings('.muted { color: #777; background: #fff; }')).toEqual([{
      offset: 0,
      message: '[rgaa/contrast] ".muted" sets #777777 on #ffffff, 4.47:1, under the 4.5:1 RGAA 3.2 asks of text: darken one or lighten the other until they reach 4.5:1.',
    }])
    expect(failing('.ok { color: #767676; background-color: #fff; }')).toEqual([])
    expect(failing('.a { color: #777; background-color: #fff; }')).toHaveLength(1)
    expect(failing('.a { &:hover { color: #000; } color: #777; background: #fff; }')).toEqual(['[rgaa/contrast] ".a" sets #777777 on #ffffff, 4.47:1'])
    expect(failing('.only-color { color: #777; }\n.only-bg { background: #fff; }')).toEqual([])
    expect(failing('p { color: #777 !important; background: white; }')).toEqual(['[rgaa/contrast] "p" sets #777777 on #ffffff, 4.47:1'])
  })

  test('large text needs 3:1: from 24px, or from 18.66px when bold', () => {
    expect(failing('h1 { color: #777; background: #fff; font-size: 1.5rem; }')).toEqual([])
    expect(failing('h1 { color: #777; background: #fff; font-size: 23px; }')).toHaveLength(1)
    expect(failing('h2 { color: #777; background: #fff; font-size: 14pt; font-weight: 700; }')).toEqual([])
    expect(failing('h2 { color: #777; background: #fff; font-size: 14pt; }')).toHaveLength(1)
    expect(contrastFindings('h1 { color: #999; background: #fff; font-size: 2rem; }')[0]!.message).toContain('under the 3:1 RGAA 3.2 asks of large text')
  })

  test('#416 hue units and out-of-range channels follow CSS Color 4, and the font shorthand and size keywords set large text', () => {
    expect(parseColor('hsl(0.5turn 100% 50%)')).toEqual([0, 255, 255])
    expect(parseColor('hsl(200grad 100% 50%)')).toEqual(parseColor('hsl(180 100% 50%)'))
    expect(parseColor('hsl(3.14159265rad 100% 50%)')).toEqual([0, 255, 255])
    expect(parseColor('hsl(60deg 100% 50%)')).toEqual([255, 255, 0])
    expect(parseColor('hsl(10foo 100% 50%)')).toBeUndefined()
    expect(parseColor('rgb(300, 0, -5)')).toEqual([255, 0, 0])
    expect(failing('p { color: #777; background: #fff; font: bold 24px/1 sans-serif; }')).toEqual([])
    expect(failing('p { color: #777; background: #fff; font-size: x-large; }')).toEqual([])
    expect(failing('p { color: #777; background: #fff; font-size: 1.5em; }')).toEqual([])
    expect(failing('p { color: #777; background: #fff; font: 14pt serif; }')).toHaveLength(1)
    expect(failing('p { color: #777; background: #fff; font: 700 14pt/1.2 serif; }')).toEqual([])
    expect(failing('p { color: #777; background: #fff; font: 12px serif; }')).toHaveLength(1)
  })

  test(':root tokens resolve, a fallback stands in for a missing one, and what cannot be read is skipped', () => {
    expect(failing(':root { --ink: #777; --paper: #fff; }\n.a { color: var(--ink); background: var(--paper); }')).toEqual(['[rgaa/contrast] ".a" sets #777777 on #ffffff, 4.47:1'])
    expect(failing(':root { --base: #777; --ink: var(--base); }\n.a { color: var(--ink); background: #fff; }')).toHaveLength(1)
    expect(failing('.a { color: var(--missing, #777); background: #fff; }')).toHaveLength(1)
    expect(failing('.a { color: var(--ui-ink); background: #fff; }')).toEqual([])
    expect(failing('.card { --ink: #777; }\n.a { color: var(--ink); background: #fff; }')).toEqual([])
    expect(failing('.a { color: #777; background: url(/bg.png) #fff; }')).toEqual([])
    expect(failing('.a { color: #777; background: linear-gradient(#fff, #eee); }')).toEqual([])
    expect(failing('.a { color: #777; background: rgb(255 255 255 / 0.5); }')).toEqual([])
    expect(failing('.a { color: #7778; background: #fff; }')).toEqual([])
    expect(failing('.a { color: oklch(0.5 0 0); background: #fff; }')).toEqual([])
    expect(failing('@keyframes pulse { from { color: #777; background: #fff; } }')).toEqual([])
  })

  test('the light and the dark scheme are each checked, by media query, data-theme or light-dark()', () => {
    const tokens = ':root { --ink: #111; --paper: #fff; }\n'
    expect(failing(`${tokens}@media (prefers-color-scheme: dark) { :root { --ink: #444; --paper: #000; } }\n.a { color: var(--ink); background: var(--paper); }`)).toEqual(['[rgaa/contrast] ".a" sets #444444 on #000000, 2.15:1 in the dark scheme'])
    expect(failing(`${tokens}[data-theme="dark"] { --ink: #444; --paper: #000; }\n.a { color: var(--ink); background: var(--paper); }`)).toEqual(['[rgaa/contrast] ".a" sets #444444 on #000000, 2.15:1 in the dark scheme'])
    expect(failing(`:root { --ink: light-dark(#777, #eee); }\n.a { color: var(--ink); background: light-dark(#fff, #000); }`)).toEqual(['[rgaa/contrast] ".a" sets #777777 on #ffffff, 4.47:1 in the light scheme'])
    expect(failing('.dark .a { color: #444; background: #000; }')).toEqual(['[rgaa/contrast] ".dark .a" sets #444444 on #000000, 2.15:1'])
    expect(failing(`${tokens}.dark { --ink: #444; --paper: #000; }\n.a { color: var(--ink); background: var(--paper); }`)).toEqual(['[rgaa/contrast] ".a" sets #444444 on #000000, 2.15:1 in the dark scheme'])
    expect(failing('@media (prefers-color-scheme: dark) { .a { color: #eee; background: #000; } }\n@media (min-width: 40rem) { @layer app { .b { color: #777; background: #fff; } } }')).toEqual(['[rgaa/contrast] ".b" sets #777777 on #ffffff, 4.47:1'])
  })

  test('colours are read as hex, rgb(), hsl() and the basic names', () => {
    expect(parseColor('#7a3667')).toEqual([122, 54, 103])
    expect(parseColor('#abcf')).toEqual([170, 187, 204])
    expect(parseColor('rgb(10, 20, 30)')).toEqual([10, 20, 30])
    expect(parseColor('rgba(10, 20, 30, 1)')).toEqual([10, 20, 30])
    expect(parseColor('rgb(100% 0% 50%)')).toEqual([255, 0, 128])
    expect(parseColor('hsl(120 100% 25%)')).toEqual([0, 128, 0])
    expect(parseColor('hsl(-120, 100%, 50%)')).toEqual([0, 0, 255])
    expect(parseColor('Navy')).toEqual([0, 0, 128])
    expect(parseColor('currentColor')).toBeUndefined()
  })

  test('prunelle check reports it at the rule\'s line, and an ignore silences it', async () => {
    const dir = makeTemp('prunelle-contrast-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'prunelle.config.ts'), `export default { lang: 'fr', compliance: { legalNotice: false } }`)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `import '../app.css'\nimport { Head } from 'prunelle'\nexport default function Home() { return <main><Head><title>Accueil</title></Head><p>home</p></main> }\n`)
    writeFileSync(join(dir, 'src/app.css'), 'body { margin: 0; }\n\n  .muted { color: #777; background: #fff; }\n')
    expect(await warningsBesidesTitle(dir)).toEqual([
      'src/app.css:3:3: warning: [rgaa/contrast] ".muted" sets #777777 on #ffffff, 4.47:1, under the 4.5:1 RGAA 3.2 asks of text: darken one or lighten the other until they reach 4.5:1.',
    ])
    writeFileSync(join(dir, 'src/app.css'), 'body { margin: 0; }\n/* prunelle-ignore rgaa/contrast */\n.muted { color: #777; background: #fff; }\n')
    expect(await warningsBesidesTitle(dir)).toEqual([])
    writeFileSync(join(dir, 'src/app.css'), '.muted { color: #777; background: #fff; }\n')
    writeFileSync(join(dir, 'prunelle.config.ts'), `export default { lang: 'fr', compliance: { legalNotice: false, ignore: ['rgaa/contrast'] } }`)
    expect(await warningsBesidesTitle(dir)).toEqual([])
  })
})

describe('#384 consent cookie expiry across restarts & locale-aware consent UI', () => {
  test('expires refused cookies from COOKIE_INVENTORY across fresh server instances and isolates parallel servers', async () => {
    const dir = makeTemp('prunelle-consent-restart-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'prunelle.config.ts'), `
      export default {
        lang: 'en',
        compliance: { legalNotice: false },
        consent: { categories: { analytics: 'Analytics' } },
      }
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import type { RequestContext } from 'prunelle/server'
      export function load(ctx: RequestContext) {
        ctx.cookies.set('ga_static', '1', { category: 'analytics', purpose: 'Stats', maxAge: 3600 })
        return { ok: true }
      }
      export default function Home() { return <main><h1>Home</h1></main> }
    `)

    // Fresh server instance that has NEVER called cookies.set('ga_static', ...) itself (simulating a restart / second worker)
    const app1 = await testApp({ root: dir })
    try {
      const revokeRes = await app1.fetch(new Request('http://localhost/_pru/consent', {
        method: 'POST',
        headers: {
          'origin': 'http://localhost',
          'content-type': 'application/json',
          'accept': 'application/json',
          'cookie': 'ga_static=oldval; pru_consent=v2:1764400000::analytics',
        },
        body: JSON.stringify({ action: 'reject-all' }),
      }))
      expect(revokeRes.status).toBe(200)
      const setCookies = revokeRes.headers.getSetCookie()
      expect(setCookies.some(c => c.startsWith('ga_static=;') && c.includes('Max-Age=0'))).toBe(true)
    }
    finally {
      await app1.dispose()
    }

    // Parallel instances with dynamic cookies do not leak remembered cookies between servers
    const dirA = makeTemp('prunelle-consent-iso-a-')
    const dirB = makeTemp('prunelle-consent-iso-b-')
    mkdirSync(join(dirA, 'src/routes'), { recursive: true })
    mkdirSync(join(dirB, 'src/routes'), { recursive: true })
    const cfg = `export default { lang: 'en', compliance: { legalNotice: false }, consent: { categories: ['analytics'] } }\n`
    writeFileSync(join(dirA, 'prunelle.config.ts'), cfg)
    writeFileSync(join(dirB, 'prunelle.config.ts'), cfg)
    writeFileSync(join(dirA, 'src/routes/index.tsx'), `
      import type { RequestContext } from 'prunelle/server'
      export function load(ctx: RequestContext) {
        const dyn = 'only_in_a'
        ctx.cookies.set(dyn, '1', { category: 'analytics' })
        return {}
      }
      export default function Home() { return <main>A</main> }
    `)
    writeFileSync(join(dirB, 'src/routes/index.tsx'), `export default function Home() { return <main>B</main> }\n`)

    const [isoA, isoB] = await Promise.all([testApp({ root: dirA }), testApp({ root: dirB })])
    try {
      await isoA.post('/_pru/consent', { acceptAll: true })
      await isoA.get('/')
      // Server B never set `only_in_a` and does not declare it in its inventory, so rejecting on B must not expire it via a shared global Map.
      const resB = await isoB.fetch(new Request('http://localhost/_pru/consent', {
        method: 'POST',
        headers: {
          'origin': 'http://localhost',
          'content-type': 'application/json',
          'accept': 'application/json',
          'cookie': 'only_in_a=1',
        },
        body: JSON.stringify({ action: 'reject-all' }),
      }))
      expect(resB.headers.getSetCookie().some(c => c.startsWith('only_in_a='))).toBe(false)
    }
    finally {
      await Promise.all([isoA.dispose(), isoB.dispose()])
    }
  })

  test('<ConsentBanner>, <ConsentPreferences>, and <CookieTable> follow ctx.locals.locale falling back to config.lang', async () => {
    const dir = makeTemp('prunelle-consent-locale-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'prunelle.config.ts'), `
      export default {
        lang: 'en',
        compliance: { legalNotice: false },
        consent: { categories: { analytics: 'Analytics' } },
      }
    `)
    writeFileSync(join(dir, 'src/routes/_middleware.ts'), `
      import type { Middleware } from 'prunelle/server'
      const mw: Middleware = (ctx, next) => {
        const lang = ctx.url.searchParams.get('locale')
        if (lang)
          (ctx.locals as { locale?: string }).locale = lang
        return next()
      }
      export default mw
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { ConsentBanner, ConsentPreferences, CookieTable } from 'prunelle'
      export default function Page() {
        return <main><ConsentBanner /><ConsentPreferences /><CookieTable /></main>
      }
    `)
    const app = await testApp({ root: dir })
    try {
      const enHtml = await (await app.get('/')).text()
      expect(enHtml).toContain('Refuse all')
      expect(enHtml).toContain('Save my choices')
      expect(enHtml).toContain('Cookies this site sets')

      const frHtml = await (await app.get('/?locale=fr')).text()
      expect(frHtml).toContain('Tout refuser')
      expect(frHtml).toContain('Enregistrer mes choix')
      expect(frHtml).toContain('Cookies déposés par ce site')
    }
    finally {
      await app.dispose()
    }
  })
})
