---
title: Eco-design & RGESN
description: Measure EcoIndex (A–G) in prunelle build --analyze and map French RGESN eco-design criteria to Prunelle defaults, build checks, and app responsibilities.
section: production
order: 4
---

Prunelle treats eco-design as an engineering constraint: ship **0 KB** of JavaScript on static pages, consolidate CSS per route, precompress everything at brotli quality 11, block third-party requests before consent, and measure every page's weight at build time.

## EcoIndex in `prunelle build --analyze`

When you run `prunelle build --analyze` (including `--static`), Prunelle computes the [GreenIT EcoIndex](https://www.ecoindex.fr/comment-ca-marche/) grade (**A–G**) and score (**0–100**) for every prerendered route from three metrics measured on the actual emitted HTML and assets:

- **DOM elements** — total opening element tags in the rendered HTML document.
- **HTTP requests**: `1` for the HTML document plus every file a visit scrolled to the bottom fetches, as the EcoIndex measures: stylesheets, eager scripts and static chunk imports, preloaded and `@font-face` fonts, every image (lazy ones included; a `<picture>`'s first `<source>` and a `srcset`'s widest candidate, as at 1920x1080), `<iframe>` pages, video posters, media that autoplays or preloads, the favicon, and each third-party URL.
- **Transfer weight**: brotli-compressed bytes of the HTML document and those files, in KB of 1000. A third-party file counts as a request, but its weight is unknown, so the report says how many were not weighed.

The score, the grades (A above 80, B above 70, C above 55, D above 40, E above 25, F above 10) and the estimates follow the reference implementation, [cnumr/ecoindex_python](https://github.com/cnumr/ecoindex_python). The grade is read from the unrounded score, so a page shown as `A (80)` scored 80.2.

This is a **static estimate**: Prunelle reads the HTML and files the build emitted, it does not load the page in a browser. Requests a script makes after load, and the weight of third-party files, are not seen. Treat the grade as a regression signal for your own pages, not as a measure to publish as is.

From the score, Prunelle derives per-view estimates for greenhouse gas emissions (**gCO2e**) and water consumption (**cl**). For dynamic routes with `paths()`, Prunelle scores every prerendered URL and reports the **worst (lowest) score** with its URL so a heavy page cannot hide behind lighter siblings.

```bash
# Human-readable bundle & EcoIndex table
prunelle build --analyze

# Machine-readable JSON for CI budgets and trend tracking
prunelle build --analyze --json

# Fail the build when any route ships more eager JS than allowed
prunelle build --max-js 20kb
```

## Budgets in `prunelle.config.ts`

A budget declared in the config holds on every build, with no flag to remember in CI:

```ts
export default defineConfig({
  budget: { js: '20kb', firstLoad: '500kb' },
})
```

`js` caps each route's gzipped eager JS and `firstLoad` the brotli bytes a first visit downloads. A route over either fails `prunelle build`, which names the route and what to cut. `--max-js` overrides `budget.js` for one run.

## Eco-design checks in `prunelle check`

| Rule | What it flags |
| :--- | :--- |
| `rgesn/autoplay` | `<video>` or `<audio>` with `autoplay`, which downloads and plays its media before anyone asks. |
| `rgesn/img-size` | `<img>` without both `width` and `height`, so the page shifts as it loads. `<Img>` and `<Picture>` from `@prunellejs/images` set them. |
| `rgesn/img-sizes` | A `srcset` of width descriptors (`480w`) without `sizes`: the browser assumes `100vw` and fetches the widest file. Skipped on an element with a spread. |
| `rgesn/large-public-file` | A file in `public/` (or your `publicDir`) over 1 MB, served as is. |

They are warnings, silenced like the other rules in [Compliance & Consent](/docs/core/compliance-and-consent).

In `--json` output, each prerendered route entry includes an `ecoIndex` object:

```json
{
  "grade": "A",
  "score": 94.6,
  "dom": 48,
  "requests": 3,
  "weightBytes": 14820,
  "ghgGrams": 1.11,
  "waterCl": 1.66
}
```

Dynamic prerendered routes also include `"url": "/posts/longest-post"` naming the heaviest URL. Routes rendered on demand show `-` in the table and omit `ecoIndex` in JSON.

## RGESN coverage matrix

The French **RGESN** (*Référentiel Général d'Écoconception de Services Numériques*, published by Arcep, Arcom, ADEME, and DINUM) organizes digital eco-design into nine families. The table below maps what Prunelle satisfies by default, what it checks or measures automatically, and what stays in the app's hands.

| RGESN theme | Met by Prunelle by default | Checked or measured by Prunelle | App responsibility |
| :--- | :--- | :--- | :--- |
| **Strategy** (*Stratégie*) | Zero-JS static output and single-binary deploys minimize infrastructure footprint from day one. | `prunelle build --analyze --json` exports per-route weight and EcoIndex metrics for tracking regressions over time. | Define service usefulness, target audience, supported devices, and environmental KPIs. |
| **Specifications** (*Spécifications*) | No client-side SPA router, telemetry, or third-party SDK bundled by default; forms work without JavaScript. | `prunelle check` flags third-party URLs (`rgpd/third-party-url`), autoplaying media (`rgesn/autoplay`) and missing legal/accessibility pages. | Limit feature scope, avoid infinite scroll or autoplay, and set data-retention policies. |
| **Architecture** | Hybrid prerendering, `export const cache`, and `--static` avoid redundant renders; immutable `/_pru/*` assets cache forever. | `prunelle build --analyze` measures first-load weight and EcoIndex per prerendered route; `budget` in `prunelle.config.ts` (or `--max-js`) fails the build on a route over its JS or first-load cap. | Choose caching TTLs for dynamic routes, paginate large datasets, and purge obsolete data. |
| **UX / UI** | Progressive enhancement: native `<form>` submissions and full-page navigations with zero JS; accessible semantic markup in `@prunellejs/ui`. | `prunelle check` runs 23 RGAA rules (`--strict` fails CI), and `prunelle a11y` scans rendered pages with axe-core in Chromium and maps the findings to RGAA criteria (a scan, not an audit). | Keep layouts simple, respect `prefers-reduced-motion`, avoid dark patterns, and keep DOM depth shallow. |
| **Contents** (*Contenus*) | `@prunellejs/images` emits responsive AVIF/WebP `<Picture>` variants; the `fonts` key of `prunelle.config.ts` self-hosts `.woff2` fonts; an embed wrapped in `<ConsentGate>` loads nothing before consent. | `prunelle build --analyze` reports font bytes, first-load bytes, and EcoIndex counts; `prunelle check` flags third-party embeds outside `<ConsentGate>`, images without dimensions or `sizes`, and files in `public/` over 1 MB. | Wrap each third-party embed in `<ConsentGate>`, write concise copy, compress uploaded media, avoid decorative auto-playing video, and subset fonts. |
| **Frontend** | 0 KB of JS on static pages; [automatic islands](/docs/core/automatic-islands) with `$hydrate="visible"` and `$hydrate="idle"` deferral; per-route consolidated CSS (`−19%` to `−45%` gz); quality-11 brotli sidecars. | `prunelle build --analyze` lists every island and why it became interactive; `--max-js` fails the build on eager JS regressions. | Defer below-the-fold islands (`export const hydrate = 'visible'`), avoid heavy client libraries, and keep DOM counts low. |
| **Backend** | Flat-string SSR with no virtual DOM; precompressed `.br`/`.gz` sidecars; standalone `--compile` binary with `14.1 ms` cold boot and `9.7 MiB` anonymous RSS (`bench-app`, 2026-12-01). | `prunelle check` catches server/client mistakes at build time; `prunelle dev` exposes `Server-Timing` breakdowns (`middleware`, `load`, `render`, `stream`). | Index database queries, avoid N+1 loads in `load()`, bound background jobs, and stream or paginate large responses. |
| **Hosting** (*Hébergement*) | Runs as a static export on any CDN (`prunelle build --static`) or a single low-memory Bun binary (`prunelle build --compile`) with `/_pru/health` probes and graceful shutdown. | Built-in `/_pru/health` and `--health` probe simplify right-sized container orchestration. | Pick a low-carbon hosting provider (PUE, WUE, energy mix), locate servers near users, and scale down idle environments. |
| **Algorithms** (*Algorithmie*) | prunelle and its plugins run no machine-learning model and call no AI service. | Nothing: prunelle cannot see what a model costs. | Justify each model, pick the smallest that does the job, cache its answers, and measure what training and inference consume. |

## The eco-design declaration

The RGESN asks a service to publish an eco-design declaration: who evaluated it, a contact, the minimum hardware it runs on, its objectives and the verdict on each criterion. `prunelle eco` builds the app and reports what it saw of the criteria it can read. It never writes a verdict: a lint that reads part of the JSX cannot back "Validé", so every verdict is yours to write.

| Criterion | What prunelle reads |
| :--- | :--- |
| 4.1 Autoplay | `rgesn/autoplay` in `prunelle check` |
| 4.4 Third-party services | `rgpd/third-party-url` in `prunelle check` |
| 6.1 Weight and requests per screen | `budget.firstLoad`, and the busiest page's request count (the request limit stays yours to set) |
| 6.3 Compression | `compress` in `prunelle.config.ts` |
| 6.5 Unused resources | the pages that ship no JavaScript (images, fonts and data stay yours to judge) |
| 6.7 One domain for static files | `assetPrefix` compared with `site`, and third-party requests measured in EcoIndex |

```bash
prunelle eco --declaration --service "Mon service" --org "Mon organisme" --contact eco@example.fr
```

`--declaration` writes `src/routes/ecoconception.tsx`: a French page laid out like the State's declaration tool, with each prerendered page's EcoIndex (labelled a static estimate), what prunelle saw for each criterion, and an `[à compléter ...]` placeholder for every verdict and every fact prunelle cannot know. Where a check reads the JSX (4.1 and 4.4), the evidence says it does not see dynamic values, the content of components or lines under `prunelle-ignore`. With no prerendered page, the declaration claims nothing about JavaScript or requests. `prunelle check` warns `rgesn/declaration` until no placeholder is left. Once you have completed the page, a second run refuses to overwrite it and exits 1: pass `--force` to draft it again.

## Keeping pages at grade A

1. **Prerender pages that do not vary per visitor** (`export const prerender = true`, `autoPrerender: true`, or `prunelle build --static`) so they are compressed once at build time and scored by EcoIndex.
2. **Defer non-critical islands** with `$hydrate="visible"` or `$hydrate="interaction"` (or `export const hydrate = 'visible'`) so their chunks stay out of first-load JS and requests. See [Automatic Islands](/docs/core/automatic-islands).
3. **Gate third-party scripts and embeds behind `<ConsentGate>`** so visitors make zero third-party requests before consenting. See [Compliance & Consent](/docs/core/compliance-and-consent).
4. **Serve modern images and self-hosted fonts** with `@prunellejs/images` and the `fonts` config key instead of hotlinked media or external font CDNs. See [Images & SEO](/docs/plugins/images-and-seo).
5. **Enforce budgets in CI** with `budget: { js: '20kb', firstLoad: '500kb' }` in `prunelle.config.ts` and `prunelle check --strict`, and archive `prunelle build --analyze --json` output across releases. See [Benchmarks](/docs/production/benchmarks) and [CLI & Testing](/docs/production/cli-and-testing).
