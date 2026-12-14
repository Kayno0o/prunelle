import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { ModuleGraph } from '../src/build/graph'
import { build } from '../src/build/index'
import { checkProject } from '../src/cli/check'
import { withoutGatedForwardLoads } from '../src/compiler/compliance-forwarded-calls'
import { useTempFixtures } from './helpers/fixtures'

const fixtures = useTempFixtures('prunelle-forwarded-src-')

// An app's own components: one forwards `props.cover` to an <img>, one a destructured `poster` to an <iframe>, one only prints its prop.
const CARD = `/** @jsxImportSource prunelle */
export function Card(props: { cover: string, title?: string }) { return <figure><img src={props.cover} alt="" width="10" height="10" /><figcaption>{props.title}</figcaption></figure> }
export function Player({ poster, label }: { poster: string, label?: string }) { return <iframe src={poster} title={label ?? 'player'} /> }
`
const THIRD = 'https://cdn.example.com/a.png'

function page(body: string, head = ''): Record<string, string> {
  return {
    'src/components/card.tsx': CARD,
    'src/routes/index.tsx': `import { Card, Player } from '../components/card'\nimport { Avatar } from '@prunellejs/ui'\n${head}\nexport const prerender = true\nexport default function Home() { return <main>${body}</main> }\n`,
  }
}

async function buildWarnings(root: string): Promise<string> {
  const lines: string[] = []
  const original = console.warn
  console.warn = (...args: unknown[]) => { lines.push(args.join(' ')) }
  try {
    await build({ root, minify: false })
  }
  finally {
    console.warn = original
  }
  return lines.join('\n')
}

// The rgpd/third-party-url lines both the build and `prunelle check` print, with the file they name.
async function reports(files: Record<string, string>): Promise<{ build: string[], check: string[] }> {
  const root = fixtures.makeApp(files, { linkWorkspace: true })
  const only = (text: string): string[] => text.split('\n').filter(line => line.includes('[rgpd/third-party-url]'))
  const built = await buildWarnings(root)
  const checked = await checkProject(root, { skipTypecheck: true })
  return { build: only(built), check: only(checked.warnings.join('\n')) }
}

describe('a third-party URL given to a component that renders it as src (#537)', () => {
  it('reports <Avatar src> of @prunellejs/ui at the page, in build and in check', async () => {
    const { build, check } = await reports(page('<Avatar name="Ada" src="https://gravatar.com/x" />'))
    for (const lines of [build, check]) {
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('src/routes/index.tsx')
      expect(lines[0]).toContain('<Avatar src="https://gravatar.com/x">')
    }
  })

  it('reports a prop of any name the component renders as src, with the rule and fix of a literal <img>', async () => {
    const { build, check } = await reports(page(`<Card cover="${THIRD}" /><Player poster="https://www.youtube.com/embed/abc" />`))
    for (const lines of [build, check]) {
      expect(lines).toHaveLength(2)
      expect(lines[0]).toContain(`<Card cover="${THIRD}"> in `)
      expect(lines[0]).toContain('loads a third-party resource without consent: self-host it')
      expect(lines[1]).toContain('<Player poster="https://www.youtube.com/embed/abc">')
    }
  })

  it('follows a component declared in the page itself and one reached through a namespace import', async () => {
    const files = {
      ...page(`<Local image="${THIRD}" /><cards.Card cover="${THIRD}" />`, `import * as cards from '../components/card'\nfunction Local(props: { image: string }) { return <img src={props.image ?? '/x.png'} alt="" width="1" height="1" /> }`),
    }
    const { build, check } = await reports(files)
    for (const lines of [build, check]) {
      expect(lines).toHaveLength(2)
      expect(lines[0]).toContain(`<Local image="${THIRD}">`)
      expect(lines[1]).toContain(`<cards.Card cover="${THIRD}">`)
    }
  })

  it('stays silent on a value that is not a literal, a path of this site, a prop the component only prints and a gate', async () => {
    const { build, check } = await reports(page(
      `<Avatar name="Ada" src={user.avatar} /><Card cover={user.cover} /><Card cover="/a.png" title="${THIRD}" /><Card cover="http://localhost:3000/a.png" /><ConsentGate category="media"><Card cover="${THIRD}" /></ConsentGate>`,
      'import { ConsentGate } from \'prunelle\'\nconst user = { avatar: \'/me.png\', cover: \'/c.png\' }',
    ))
    expect(build).toEqual([])
    expect(check).toEqual([])
  })

  it.each(['video', 'url'])('stays silent on a component that wraps its own embed in a ConsentGate, whatever its prop %s is called (#556)', async (prop) => {
    const files = {
      'src/components/embed.tsx': `/** @jsxImportSource prunelle */\nimport { ConsentGate } from 'prunelle'\nexport function Embed(p: { ${prop}: string }) { return <ConsentGate category="media"><iframe src={p.${prop}} title="video" /></ConsentGate> }\n`,
      'src/routes/index.tsx': `import { Embed } from '../components/embed'\nexport const prerender = true\nexport default function Home() { return <main><Embed ${prop}="https://www.youtube.com/embed/x" /></main> }\n`,
    }
    const { build, check } = await reports(files)
    expect(build).toEqual([])
    expect(check).toEqual([])
  })

  it('takes back only the third-party warning of a gated call, not another warning at the same place (#556)', () => {
    const root = fixtures.makeApp({
      'src/components/embed.tsx': `/** @jsxImportSource prunelle */\nimport { ConsentGate } from 'prunelle'\nexport function Embed(p: { url: string }) { return <ConsentGate category="media"><iframe src={p.url} title="video" /></ConsentGate> }\n`,
      'src/routes/index.tsx': `import { Embed } from '../components/embed'\nexport default function Home() { return <main><Embed url="https://www.youtube.com/embed/x" /></main> }\n`,
    }, { linkWorkspace: true })
    const graph = new ModuleGraph(root)
    const page = join(root, 'src/routes/index.tsx')
    const analysis = graph.load(page)
    const third = analysis.warnings.filter(w => w.rule === 'rgpd/third-party-url')
    expect(third).toHaveLength(1)
    const other = { message: 'other', start: third[0]!.start, rule: 'rgaa/page-title' as const }
    const kept = withoutGatedForwardLoads([...third, other].map(warning => ({ file: page, warning })), graph)
    expect(kept.map(item => item.warning)).toEqual([other])
  })

  it('stays silent on the origin of the site', async () => {
    const files = { ...page(`<Card cover="https://my-site.fr/a.png" />`), 'prunelle.config.ts': 'export default { site: \'https://my-site.fr\' }\n' }
    const { build, check } = await reports(files)
    expect(build).toEqual([])
    expect(check).toEqual([])
  })

  it('is silenced by prunelle-ignore on the call and by compliance.ignore', async () => {
    const ignored = await reports(page(`{/* prunelle-ignore rgpd/third-party-url */}<Card cover="${THIRD}" />`))
    expect(ignored.build).toEqual([])
    expect(ignored.check).toEqual([])
    const configured = await reports({ ...page(`<Card cover="${THIRD}" />`), 'prunelle.config.ts': 'export default { compliance: { ignore: [\'rgpd/third-party-url\'] } }\n' })
    expect(configured.build).toEqual([])
    expect(configured.check).toEqual([])
  })

  it('does not report the component that only forwards its own prop', async () => {
    const root = fixtures.makeApp(page('<Card cover="/a.png" />'))
    const built = await buildWarnings(root)
    expect(built).not.toContain('card.tsx')
    const checked = await checkProject(root, { skipTypecheck: true })
    expect(checked.warnings.join('\n')).not.toContain('card.tsx')
  })
})
