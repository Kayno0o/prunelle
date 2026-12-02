---
title: Project Structure
description: File-based routing, layouts, middleware, custom matchers, actions, CSS, static assets, and prunelle.config.ts conventions.
section: getting-started
order: 3
---

A typical Prunelle project stays flat and predictable:

```text
my-app/
├── .dockerignore              # what the Dockerfile never copies: dependencies, the build, .env files and data
├── .gitignore                 # dependencies, the build, caches, .env files, data/ and data-prod/
├── .mcp.json                  # Registers `prunelle mcp` stdio dev server for coding agents
├── AGENTS.md                  # Points coding agents at node_modules/prunelle/llms.txt
├── Dockerfile                 # Builds the app into one binary, run without root
├── compose.yaml               # app template: the image on 127.0.0.1, its SQLite data in data-prod/
├── prunelle.config.ts         # Shared site, lang, security, consent, and plugins
├── public/                    # Served at / (ETag/304 in prod, precompressed .br/.gz; dotfiles stay out except .well-known/)
├── src/
│   ├── app.css                # Optional global stylesheet (CSS, CSS Modules, or Tailwind v4)
│   ├── actions/
│   │   └── preferences.ts     # Server actions (auto-stubbed on client)
│   ├── components/
│   │   ├── Counter.tsx        # Interactive -> auto-island
│   │   └── Header.tsx         # Static -> 0 KB JS
│   ├── params/
│   │   └── sku.ts             # Optional custom route param matchers
│   └── routes/
│       ├── _layout.tsx        # Root layout (wraps all nested routes)
│       ├── _middleware.ts     # Runs before matching routes and actions in this folder
│       ├── _404.tsx           # Custom 404 page (also emitted as 404.html)
│       ├── _403.tsx           # Optional status pages (_401, _403, _429, _503)
│       ├── _error.tsx         # Error boundary page
│       ├── index.tsx          # GET /
│       ├── posts/
│       │   └── [slug].tsx     # GET /posts/:slug
│       └── api/
│           └── health.ts      # GET /api/health (Web Request -> Response)
└── package.json
```

## TypeScript & editor plugin (`prunelle/ts-plugin`)

Enable Prunelle's JSX import source and language-service plugin in `tsconfig.json` (written automatically by `prunelle new`):

```json
{
  "compilerOptions": {
    "jsx": "react-jsx",
    "jsxImportSource": "prunelle",
    "noEmit": true,
    "plugins": [
      { "name": "prunelle/ts-plugin" }
    ]
  }
}
```

`prunelle/ts-plugin` reports Prunelle compiler errors, compliance warnings, and 18 mechanical quick fixes (`count` → `count.value`, `onclick` → `onClick`, `onChange` → `onInput`, `client:visible` → `$hydrate="visible"`, etc.) directly inside `tsserver`-based editors (select the workspace TypeScript version in VS Code; `tsserver`-only until `tsgo` supports plugins). Optional plugin config accepts `site` and `compliance`.

## Styling & CSS Modules

Import `.css` or `*.module.css` directly from any layout, route, or component:

```tsx
import '../app.css'
import styles from './Card.module.css'

export function Card({ title }: { title: string }) {
  return <section class={styles.card}><h2>{title}</h2></section>
}
```

At build time, `prunelle build` consolidates local stylesheets into at most one site-wide immutable cached sheet plus one per-route sheet, preserving `@layer` and plugin-before-app cascade order.

## Configuration (`prunelle.config.ts`)

Declare shared settings like `site`, `lang`, and `trustProxy` once at the top level — plugins inherit them automatically:

```ts
import { seo } from '@prunellejs/seo'
import { ui } from '@prunellejs/ui/plugin'
import { defineConfig } from 'prunelle/config'

export default defineConfig({
  site: 'https://example.com',
  lang: 'en',
  plugins: [
    ui({ grammar: 'prunelle' }),
    seo({ name: 'My App', titleTemplate: '%s | My App' }),
  ],
})
```
