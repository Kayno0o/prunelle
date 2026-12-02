---
title: Introduction
description: Why Prunelle exists — standard TypeScript and TSX, zero-directive islands, .value signals, French web law checks, and single-binary deploys.
section: getting-started
order: 1
---

Prunelle is a Bun-native full-stack web framework. You write standard TypeScript and TSX, and Prunelle decides what reaches the browser: static pages ship **0 KB** of JavaScript, interactive components become islands automatically, and production deploys as a Bun server, a static export, or a single executable.

## What makes Prunelle different

- **Zero directives**: No `'use client'`, no `'use server'`, no `client:load`. `oxc-parser` analyzes every `.tsx` file at build time and splits static SSR trees from interactive `<pru-island>` roots per component.
- **Plain `.value` signals**: A push-pull doubly-linked-list reactivity kernel (`signal`, `computed`, `effect`, `batch`, `selector`, `store`) with standard TypeScript and zero compiler assignment magic.
- **Fast SSR & route caching**: Static JSX compiles to flat string concatenation (in-process, gzip responses of a 500-product page: `4,789` renders/s uncached and `233,899` with `export const cache = '1h'`; measured 2026-12-01 on `bench-app`, see [Benchmarks](/docs/production/benchmarks)).
- **Unified server actions**: Write one `action(schema, handler)` with any Standard Schema validator (Zod, Valibot, ArkType, TypeBox). It works as a zero-JS progressive `<form action={fn} method="post">` with automatic HTML5 constraints and bot protection, and as a typed island RPC via `useAction()`.
- **Secure by default, French law checked**: Strict SHA-256 hashed CSP and CSRF verification before middleware. `prunelle check` and `prunelle build` run 35 RGAA, RGESN, RGPD and LCEN rules and warn with the fix, `--analyze` gives each prerendered page a static GreenIT EcoIndex estimate, and `<ConsentGate>` gates third-party markup on consent with zero client JS. These are checks and scaffolding, not a certification of your app: see [Compliance & Consent](/docs/core/compliance-and-consent).
- **Single-pass build & `--compile`**: One `Bun.build()` pass builds `bench-app` in `24.2 ms` clean (no typecheck), consolidates stylesheets into a single site-wide cached sheet, and `prunelle build --compile` packs everything into a standalone executable with a `14.1 ms` cold boot and `9.7 MiB` anonymous RSS (2026-12-01). See [Benchmarks](/docs/production/benchmarks).
- **Small core, modular plugins**: Twenty-one first-party plugins (22 packages total with `prunelle`: `@prunellejs/ui`, `@prunellejs/auth`, `@prunellejs/db`, `@prunellejs/jobs`, `@prunellejs/otel`, `@prunellejs/files`, `@prunellejs/pwa`, `@prunellejs/content`, `@prunellejs/cms`, `@prunellejs/search`, `@prunellejs/analytics`, `@prunellejs/live`, `@prunellejs/mcp`, `@prunellejs/openapi`, `@prunellejs/images`, `@prunellejs/seo`, `@prunellejs/i18n`, `@prunellejs/mail`, `@prunellejs/icons`, `@prunellejs/tailwind`, `@prunellejs/spa`) all plug in through the public `PrunellePlugin` contract.

## A quick taste

An interactive component needs no directive — reading a `signal` or attaching an `onClick` handler turns it into an island automatically:

```tsx
// src/components/Counter.tsx
import { signal } from 'prunelle'

export function Counter({ start = 0 }: { start?: number }) {
  const count = signal(start)
  return (
    <button type="button" onClick={() => count.value++}>
      Clicked {count.value}
    </button>
  )
}
```

An `async` route runs strictly on the server and ships **0 KB** of JavaScript for its static markup, hydrating only `<Counter />`:

```tsx
// src/routes/index.tsx
import { Head } from 'prunelle'
import { Counter } from '../components/Counter'
import { db } from '../db'

export default async function Home() {
  const posts = await db.posts.list()
  return (
    <>
      <Head><title>Blog</title></Head>
      <h1>Posts</h1>
      <Counter start={0} />
      <ul>
        {posts.map(post => (
          <li key={post.id}><a href={`/posts/${post.slug}`}>{post.title}</a></li>
        ))}
      </ul>
    </>
  )
}
```

<Callout title="Built for coding agents" tone="tip">
The entire Prunelle API is one file, [`/llms.txt`](/llms.txt) (262 lines, 73 KB, shipped at `node_modules/prunelle/llms.txt`). Every scaffolded app includes `AGENTS.md`, `.mcp.json` for the built-in `prunelle mcp` dev server, `prunelle docs <words>` to search installed `llms.txt` files, and `prunelle render <url>` for zero-port response checks.
</Callout>
