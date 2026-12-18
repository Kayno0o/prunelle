import { join } from 'node:path'
import { shareCard } from '@prunellejs/images/plugin'
import { Head } from 'prunelle'
import pkg from '../../../packages/prunelle/package.json'
import { Mark } from '../components/Mark'
import { RunningHead } from '../components/RunningHead'
import { DOCS_ROOT, getNavGroups } from '../content'
import { COPY_CODE_SCRIPT } from '../copy-code'
import { highlight } from '../highlight'

export const prerender = true

const START = `bunx prunelle new my-app --template app
cd my-app && bun run dev`

const PILLARS = [
  {
    num: '01',
    title: 'Zero directives',
    body: 'Write plain TypeScript and TSX. Static routes ship 0 KB of JS, and components that use signals or events become islands automatically.',
  },
  {
    num: '02',
    title: 'Mistakes caught early',
    body: 'Types, compile checks, and prunelle check refuse broken links, server imports in islands, bad form fields, and React/Solid habits before deploy.',
  },
  {
    num: '03',
    title: 'Secure by default, French law checked',
    body: 'Strict hashed CSP and CSRF verification out of the box, plus RGAA, RGPD, RGESN and LCEN checks that name the fix, EcoIndex budgets, and zero-JS consent gating. Checks and scaffolding, not a certification.',
  },
  {
    num: '04',
    title: 'One binary or static HTML',
    body: 'Deploy a Bun server, a CDN-ready static export with brotli-11 sidecars, or a standalone --compile executable that boots in ~14 ms.',
  },
]

const HIGHLIGHTS = [
  { value: '14.1 ms', label: 'Compiled cold boot', detail: '9.7 MiB anonymous RSS, 2026-12-01' },
  { value: '234k/s', label: 'Cached renders (gzip)', detail: 'in-process, export const cache = \'1h\'' },
  { value: '24.2 ms', label: 'Clean build', detail: 'Single Bun.build() pass, no typecheck' },
  { value: '−45% CSS', label: 'Per-route UI styles', detail: 'Consolidated into 1 sheet, v0.3.0' },
]

// bench:start
const BENCH = [
  { name: 'prunelle', kind: 'full framework', products: '3.1 KB', table: '6.0 KB', ssr: '9,273', rows: '217.6 ms', build: '82.0 ms' },
  { name: 'kay v1', kind: 'full framework', products: '10.0 KB', table: '12.1 KB', ssr: '3,575', rows: '237.0 ms', build: '446 ms' },
  { name: 'Solid', kind: 'bare library', products: '7.4 KB', table: '7.4 KB', ssr: '1,722', rows: '227.9 ms', build: '142 ms' },
  { name: 'SolidStart', kind: 'full framework', products: '30.6 KB', table: '15.3 KB', ssr: '424', rows: '231.7 ms', build: '2,809 ms' },
  { name: 'Svelte', kind: 'bare library', products: '20.0 KB', table: '20.0 KB', ssr: '3,413', rows: '233.8 ms', build: '88.2 ms' },
  { name: 'SvelteKit', kind: 'full framework', products: '33.7 KB', table: '33.9 KB', ssr: '1,020', rows: '241.3 ms', build: '815 ms' },
  { name: 'Astro', kind: 'full framework', products: '7.8 KB', table: '8.7 KB', ssr: '1,901', rows: '223.7 ms', build: '690 ms' },
  { name: 'Next.js', kind: 'full framework', products: '112.5 KB', table: '113.4 KB', ssr: 'not measured', rows: '348.6 ms', build: '2,188 ms' },
  { name: 'Nuxt', kind: 'full framework', products: '68.7 KB', table: '64.9 KB', ssr: '570', rows: '246.8 ms', build: '2,198 ms' },
]
// bench:end

export default function HomePage() {
  const groups = getNavGroups()
  const ogImage = shareCard({
    title: 'prunelle, a web framework for Bun',
    badge: `Version ${pkg.version}`,
    image: join(DOCS_ROOT, 'src/prunelle-card.svg'),
  })

  return (
    <>
      <Head>
        <title>prunelle, a web framework for Bun</title>
        <meta property="og:image" content={ogImage} />
      </Head>
      <RunningHead left="A web framework for Bun" right={`Version ${pkg.version}`} />

      <div class="title-page">
        <div>
          <p class="kicker">
            {`prunelle ${pkg.version} · `}
            <b lang="fr">la prunelle</b>
            , the pupil of the eye
          </p>
          <h1 class="hero">
            Lets in only what the page
            {' '}
            <em>needs.</em>
          </h1>
          <p class="lead">Write plain TypeScript and TSX. Prunelle decides what reaches the browser: static pages ship 0 KB of JS, interactive parts become islands on their own, and production deploys as one binary or a static export.</p>
          <div class="actions">
            <a data-ui="button" data-tone="accent" href="/docs/getting-started/quickstart">Get started</a>
            <a class="text-link" href="/docs/getting-started/introduction">Read the docs</a>
          </div>
          <figure class="listing">
            <figcaption>
              <span>Start a site · bash</span>
              <button type="button" class="listing-copy">Copy</button>
            </figcaption>
            <div innerHTML={highlight(START, 'bash')} />
          </figure>
        </div>

        <div>
          <div class="eye-note">
            <Mark size="large" />
            <p>A cat's pupil narrows to a slit in daylight and opens wide in the dark. Prunelle lets JavaScript through the same way: only where a page needs it.</p>
          </div>
          <nav class="sommaire" aria-labelledby="sommaire-title">
            <h2 id="sommaire-title">Contents</h2>
            <ol>
              {groups.map(group => (
                <li key={group.id}>
                  <a class="ch" href={group.items[0]!.href}>
                    <i>{group.part}</i>
                    <span>
                      {group.label}
                      <small>{group.blurb}</small>
                    </span>
                  </a>
                </li>
              ))}
            </ol>
          </nav>
        </div>
      </div>

      <section class="pillars" aria-label="Core principles">
        <ol>
          {PILLARS.map(p => (
            <li key={p.num}>
              <span class="pillar-num" aria-hidden="true">{p.num}</span>
              <h3>{p.title}</h3>
              <p>{p.body}</p>
            </li>
          ))}
        </ol>
      </section>

      <section class="measured" id="benchmarks" aria-labelledby="measured-title">
        <div class="measured-head">
          <h2 id="measured-title">Measured</h2>
          <a class="text-link" href="/docs/production/benchmarks">Method, dates &amp; real-app benchmarks</a>
        </div>

        <dl class="figures">
          {HIGHLIGHTS.map(h => (
            <div key={h.label}>
              <dt>{h.label}</dt>
              <dd class="figure-val">{h.value}</dd>
              <dd class="figure-detail">{h.detail}</dd>
            </div>
          ))}
        </dl>

        <div class="table-scroll" tabIndex={0} role="region" aria-label="Benchmark figures">
          <table aria-labelledby="bench-caption">
            <thead>
              <tr>
                <th scope="col">Framework</th>
                <th scope="col">Kind</th>
                <th scope="col">Products JS (gz)</th>
                <th scope="col">Table JS (gz)</th>
                <th scope="col">Renders/s</th>
                <th scope="col">Create 10k rows</th>
                <th scope="col">Clean build</th>
              </tr>
            </thead>
            <tbody>
              {BENCH.map(row => (
                <tr key={row.name} data-self={row.name === 'prunelle' ? '' : undefined}>
                  <th scope="row">{row.name}</th>
                  <td>{row.kind}</td>
                  <td>{row.products}</td>
                  <td>{row.table}</td>
                  <td>{row.ssr}</td>
                  <td>{row.rows}</td>
                  <td>{row.build}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p class="table-caption" id="bench-caption">Table 1 · One harness, bun run bench:compare, builds and measures every framework on the same app and machine; the method, versions and date are on the benchmarks page. JS is what crossed the network, build files in brotli. Renders/s are in-process calls of the request handler, each rendering the 500-product page. Lower JS, row creation, and build times are better. The harness and every app are public in <a class="text-link" href="https://github.com/Kayno0o/prunelle/tree/main/bench-compare">bench-compare/</a>: if you use one of these frameworks and your app could be written better, send the change.</p>
      </section>
      <script>{COPY_CODE_SCRIPT}</script>
    </>
  )
}
