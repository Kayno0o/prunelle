import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDataTable } from '../../ui/src/behaviors'
import { ejectGrammar, ui } from '../../ui/src/plugin'
import { build } from '../src/build/index'
import { testApp } from '../src/test/index'

const UI_ENTRY = join(import.meta.dir, '../../ui/src/index.ts')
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

describe('@prunellejs/ui v2 — Platform-first primitives & Pure CSS Style Grammars', () => {
  it('ships 0 KB client JS when a page uses only static & native-platform primitives', async () => {
    const dir = makeTemp('prunelle-ui-static-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })

    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import {
        Accordion, AccordionItem, Badge, Button, Card, CardBody, CardFooter, CardHeader,
        Checkbox, Cluster, Field, Grid, Notice, Popover, Progress, RadioGroup, Stack, Switch,
      } from ${JSON.stringify(UI_ENTRY)}

      export default async function Home() {
        return (
          <Stack gap="1.5rem">
            <Cluster>
              <Button tone="accent">Save</Button>
              <Button variant="outline" href="/docs">Docs</Button>
              <Badge tone="success">Ready</Badge>
            </Cluster>
            <Notice tone="warning">Check your settings.</Notice>
            <Grid min="14rem">
              <Card>
                <CardHeader>Card One</CardHeader>
                <CardBody>Zero JS semantic markup.</CardBody>
                <CardFooter>Footer</CardFooter>
              </Card>
            </Grid>
            <Field id="email" label="Email" hint="Work email" required>
              <input id="email" name="email" type="email" />
            </Field>
            <Switch name="dark" label="Dark mode" checked />
            <Checkbox name="terms" label="Accept terms" />
            <RadioGroup name="tier" legend="Tier" defaultValue="free" options={[{ value: 'free', label: 'Free' }, { value: 'pro', label: 'Pro' }]} />
            <Accordion>
              <AccordionItem title="Question 1" group="faq" open>Answer 1</AccordionItem>
              <AccordionItem title="Question 2" group="faq">Answer 2</AccordionItem>
            </Accordion>
            <Popover id="info-pop" triggerLabel="Info">Native popover content</Popover>
            <Progress label="Deploying" value={62} />
            <Progress label="Building 48 pages" />
          </Stack>
        )
      }
    `)

    const plugins = [ui({ grammar: 'editorial' })]
    const manifest = await build({ root: dir, plugins })
    // 0 KB JS runtime!
    expect(manifest.runtimeScript).toBeUndefined()
    expect(manifest.styles.length).toBe(1)

    const app = await testApp({ root: dir, plugins, prebuilt: true })
    const html = await (await app.get('/')).text()
    // No script file: the speculation rules are data, and the Popover's inline guard imports the platform fallback only where anchor positioning is missing.
    expect(html.match(/<script\b[^>]*\bsrc=/g)).toBeNull()
    expect(html.replace(/<script type="speculationrules">[\s\S]*?<\/script>/, '').match(/<script\b/g)).toEqual(['<script'])
    // Custom non-token lengths emit validated inline CSS custom properties (cross-browser under DEFAULT_CSP); token gaps emit no inline style.
    expect(html).toContain('data-ui="button"')
    expect(html).toContain('data-ui="card"')
    expect(html).toContain('data-ui="switch"')
    expect(html).toContain('data-ui="checkbox"')
    expect(html).toContain('data-ui="radio-group"')
    expect(html).toContain('data-ui="accordion"')
    expect(html).toContain('popovertarget="info-pop"')
    // A value rounds to a 5% step the grammar reads, since a style attribute would need 'unsafe-inline'
    expect(html).toMatch(/<span data-ui="progress" data-value="60">/)
    expect(html).toMatch(/<progress value="62" max="100" aria-label="Deploying"><\/progress>/)
    // Without a value the native bar is indeterminate
    expect(html).toMatch(/<span data-ui="progress"><span data-part="eye" aria-hidden="true"><\/span><progress aria-label="Building 48 pages"><\/progress>/)
    expect(html).toContain('data-layout="stack"')
    expect(html).toContain('style="--ui-gap:1.5rem;"')
    expect(html).toContain('style="--ui-min:14rem;"')
    expect(html).not.toContain('data-gap-value=')
    expect(html).not.toContain('data-min-value=')
  })

  it('ejects a complete standalone CSS Grammar file via ejectGrammar()', () => {
    const dir = makeTemp('prunelle-ui-eject-')
    const out = ejectGrammar(dir, 'workshop', 'src/styles/my-ui.css')
    expect(existsSync(out)).toBe(true)
    const css = readFileSync(out, 'utf8')
    expect(css).toContain('@layer pru-ui')
    expect(css).toContain('[data-layout="stack"]')
    expect(css).toContain('Grammar: Workshop')
    expect(css).not.toContain("@import '../bare.css'")

    const orbitOut = ejectGrammar(dir, 'orbit', 'src/styles/orbit.css')
    const orbitCss = readFileSync(orbitOut, 'utf8')
    expect(orbitCss).toContain('Grammar: Orbit')
    expect(orbitCss).toContain('body::before')
    expect(orbitCss).toContain('radial-gradient')
    expect(orbitCss).not.toContain("@import '../bare.css'")

    const prunelleCss = readFileSync(ejectGrammar(dir, 'prunelle', 'src/styles/prunelle.css'), 'utf8')
    expect(prunelleCss).toContain('Grammar: Prunelle')
    expect(prunelleCss).toContain('[data-ui="progress"]')
  })

  it('provides headless createDataTable() sorting, filtering, selection & pagination', () => {
    const rows = [
      { id: 1, name: 'Charlie', score: 20 },
      { id: 2, name: 'Alice', score: 50 },
      { id: 3, name: 'Bob', score: 30 },
    ]
    const table = createDataTable({ rows: () => rows, getKey: r => r.id, pageSize: 2 })
    expect(table.visible.value.length).toBe(2)
    expect(table.totalPages.value).toBe(2)

    table.toggleSort('name')
    expect(table.filtered.value.map(r => r.name)).toEqual(['Alice', 'Bob', 'Charlie'])
    table.toggleSort('name')
    expect(table.filtered.value.map(r => r.name)).toEqual(['Charlie', 'Bob', 'Alice'])

    table.query.value = 'ali'
    expect(table.filtered.value.map(r => r.name)).toEqual(['Alice'])

    table.toggleSelect(2)
    expect(table.isSelected(2)).toBe(true)
    expect(table.isSelected(1)).toBe(false)
    table.clearSelection()
    expect(table.isSelected(2)).toBe(false)
  })

  it('ui({ emitGrammars: true }) emits all self-contained grammar CSS files into public/grammars/', () => {
    const emitted = new Map<string, string>()
    const plugin = ui({ grammar: false, emitGrammars: true })
    expect(plugin.css).toBeUndefined()
    expect(plugin.build).toBeDefined()
    plugin.build!({
      emitAsset: () => '',
      emitPublic(relPath: string, content: string | Uint8Array) {
        emitted.set(relPath, typeof content === 'string' ? content : new TextDecoder().decode(content))
        return `/${relPath}`
      },
    } as never)

    for (const g of ['bare', 'editorial', 'workshop', 'console', 'soft', 'orbit', 'prunelle']) {
      const css = emitted.get(`grammars/${g}.css`)
      expect(css).toBeDefined()
      expect(css).not.toContain('../bare.css')
      expect(css).toContain('[data-ui=')
    }

    const custom = new Map<string, string>()
    ui({ emitGrammars: { dir: 'themes', grammars: ['orbit', 'bare'] } }).build!({
      emitAsset: () => '',
      emitPublic(relPath: string, content: string | Uint8Array) {
        custom.set(relPath, typeof content === 'string' ? content : new TextDecoder().decode(content))
        return `/${relPath}`
      },
    } as never)
    expect([...custom.keys()].sort()).toEqual(['themes/bare.css', 'themes/orbit.css'])
  })
})
