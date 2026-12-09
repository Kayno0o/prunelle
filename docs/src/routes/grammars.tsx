import {
  Accordion,
  AccordionItem,
  Badge,
  Button,
  Card,
  CardBody,
  CardFooter,
  CardHeader,
  Checkbox,
  Cluster,
  Field,
  Grid,
  Menu,
  Notice,
  Progress,
  RadioGroup,
  Select,
  Stack,
  Switch,
  Tabs,
} from '@prunellejs/ui'
import { join } from 'node:path'
import { shareCard } from '@prunellejs/images/plugin'
import { Head } from 'prunelle'
import pkg from '../../../packages/prunelle/package.json'
import { GrammarDemo } from '../components/GrammarDemo'
import { RunningHead } from '../components/RunningHead'
import { DOCS_ROOT } from '../content'

export const prerender = true

export default function GrammarsPage() {
  const ogImage = shareCard({
    title: 'UI Style Grammars',
    badge: '@prunellejs/ui',
    image: join(DOCS_ROOT, 'src/prunelle-card.svg'),
  })

  return (
    <>
      <Head>
        <title>UI Style Grammars</title>
        <meta name="description" content="Switch @prunellejs/ui between Prunelle, Orbit, Editorial, Workshop, Console, Soft, and Bare in pure CSS with zero JS styling runtime." />
        <meta property="og:image" content={ogImage} />
      </Head>
      <RunningHead left="@prunellejs/ui" right="Grammars" />

      <div class="plates">
        <Stack gap="2rem">
          <div>
            <h1>Same DOM. Six structurally different apps.</h1>
            <p class="lead">
              Switch the active CSS Grammar below without touching a single component or shipping a JS recipe engine.
              Every grammar compiles per-route CSS automatically and can be ejected into one file with <code>prunelle ui-eject</code>.
            </p>
            <GrammarDemo />
          </div>

          <Grid min="20rem" gap="1.25rem">
            <Card>
              <CardHeader><h2 class="card-title">Zero-JS Form Controls</h2></CardHeader>
              <CardBody>
                <Stack gap="0.9rem">
                  <Field id="project-slug" label="Project slug" hint="Lowercase URL-safe identifier">
                    <input id="project-slug" type="text" value="my-app" />
                  </Field>
                  <Switch name="strict" label="Zero-JS static routes by default" checked />
                  <Checkbox name="compile" label="Compile single Bun executable (--compile)" checked />
                  <RadioGroup
                    name="target"
                    legend="Deploy target"
                    defaultValue="binary"
                    options={[
                      { value: 'binary', label: 'Single executable', hint: '~15 ms cold start' },
                      { value: 'static', label: 'Static HTML export', hint: 'CDN-ready' },
                    ]}
                  />
                  <Progress label="Building 48 pages, 30%" value={30} />
                  <Progress label="Deploying, 62%" value={62} />
                </Stack>
              </CardBody>
              <CardFooter>
                <Cluster>
                  <Button tone="accent" size="sm">Save settings</Button>
                  <Button variant="ghost" size="sm">Reset</Button>
                </Cluster>
              </CardFooter>
            </Card>

            <Card>
              <CardHeader><h2 class="card-title">States &amp; Interactive Islands</h2></CardHeader>
              <CardBody>
                <Stack gap="1rem">
                  <Cluster>
                    <Badge tone="accent">{`v${pkg.version}`}</Badge>
                    <Badge tone="success">Grade A</Badge>
                    <Badge tone="warning">experimental</Badge>
                    <Badge tone="danger">breaking</Badge>
                  </Cluster>
                  <Notice tone="accent">
                    All styles live inside <code>@layer pru-ui</code> so your app CSS or Tailwind utilities always win without <code>!important</code>.
                  </Notice>
                  <Cluster>
                    <Menu
                      label="Actions Menu"
                      items={[
                        { id: 'eject', label: 'prunelle ui-eject prunelle' },
                        { id: 'build', label: 'prunelle build --static' },
                        { id: 'compile', label: 'prunelle build --compile' },
                      ]}
                    />
                    <Select
                      name="default-grammar"
                      ariaLabel="Default Grammar"
                      defaultValue="prunelle"
                      options={[
                        { value: 'prunelle', label: 'Prunelle' },
                        { value: 'orbit', label: 'Orbit' },
                        { value: 'editorial', label: 'Editorial' },
                        { value: 'workshop', label: 'Workshop' },
                        { value: 'console', label: 'Console' },
                        { value: 'soft', label: 'Soft' },
                      ]}
                    />
                  </Cluster>
                  <Tabs
                    defaultValue="css"
                    items={[
                      { id: 'css', label: 'Pure CSS', content: 'Tokenized @layer pru-ui sheets ship only the components each route renders, with native light-dark() support.' },
                      { id: 'eject', label: 'One-File Eject', content: 'Run prunelle ui-eject prunelle to copy the complete standalone grammar into your repo and customize freely.' },
                    ]}
                  />
                  <Accordion>
                    <AccordionItem group="g-faq" title="Does Accordion ship client JS?" open>
                      <p style="margin:0">No — it uses native HTML <code>&lt;details name="g-faq"&gt;</code> for exclusive disclosure with 0 KB JS.</p>
                    </AccordionItem>
                    <AccordionItem group="g-faq" title="Can I customize just the accent color?">
                      <p style="margin:0">Yes — set <code>:root {'{ --ui-accent: #7cc4e8; }'}</code> in your own stylesheet.</p>
                    </AccordionItem>
                  </Accordion>
                </Stack>
              </CardBody>
            </Card>
          </Grid>
        </Stack>
      </div>
    </>
  )
}
