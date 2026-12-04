---
title: Writing a plugin
description: Scaffold a plugin package, report its misuse at the right moment, test it with testApp, document it for agents in llms.txt, and publish it.
section: production
order: 6
---

A plugin is a package exporting a function that returns `definePlugin({ … })`. The first-party `@prunellejs/*` packages are written the same way, with no access a third-party plugin lacks. This page goes from an empty folder to a published package; the [Plugin API](/docs/production/plugin-api) lists every hook.

## Scaffold it

```sh
bunx prunelle new prunelle-security-txt --template plugin
cd prunelle-security-txt
bun install
bun test
```

The template is a working plugin serving `/.well-known/security.txt`, small enough to read in one go and replace:

| File | What it holds |
| --- | --- |
| `src/index.ts` | the factory, `securityTxt(options)` |
| `tests/plugin.test.ts` | its tests, run against the app in `tests/fixture` |
| `llms.txt` | its reference for coding agents |
| `package.json` | `prunelle` as a peer dependency, `src` and `llms.txt` as the published files |

The folder's name becomes the package name and the plugin's `name`. Prunelle prints that name before each message `requires()` returns; the template starts its other messages with it too, so a reader knows which plugin spoke.

## Report each mistake at its moment

Prunelle reports a mistake as early as it can, and a plugin follows the same order. Each message names the option and its fix.

- **A misused option** throws from the factory, so the config fails to load with the plugin's message. The template throws for a contact that is neither a `mailto:` nor an `https://` URL.
- **What may be intended** is a `ctx.warn()` in `check()`, which `prunelle check` prints and `--strict` fails on. Use `ctx.error()` for what is always wrong but can only be seen once the app is known, such as a file missing from the app. Tag a warning with its rule, `[security-txt/expiry] ...`, and declare the tag so an app can list it in `compliance.ignore`: `declare module 'prunelle/config' { interface PrunellePluginRules { 'security-txt/expiry': true } }`.
- **What production cannot run without** is a message returned by `requires()`. A production start refuses while any is returned, and `prunelle dev`, tests and `prunelle check` warn. The template returns one once the file's expiry date has passed.

```ts
export function securityTxt(options: SecurityTxtOptions): PrunellePlugin {
  if (!CONTACT_RE.test(options.contact))
    throw new Error(`prunelle-security-txt: contact "${options.contact}" is neither a mailto: nor an https:// URL: give the address reports go to, such as mailto:security@example.com.`)
  // …
  return definePlugin({
    name: 'prunelle-security-txt',
    server(api) {
      api.route('GET', '/.well-known/security.txt', () => new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8' } }))
    },
    check(ctx) { /* ctx.warn() when the expiry is more than a year ahead */ },
    requires() { /* a message once it has expired */ },
  })
}
```

Timers, connections and caches are created in `server(api)` and released in `api.onShutdown()`, never in the factory: `prunelle dev` starts a new server on the same plugin before stopping the old one.

## Test it

`testApp` from `prunelle/test` builds an app in-process with no port bound, and its `plugins` option replaces those of the app's config. The template mounts the plugin on the smallest app that renders, in `tests/fixture`:

```ts
import { testApp } from 'prunelle/test'
import { securityTxt } from '../src/index'

const root = join(import.meta.dir, 'fixture')

it('serves the contact and the expiry date', async () => {
  await using app = await testApp({ root, plugins: [securityTxt({ contact: 'mailto:security@example.com', expires: '2027-06-30' })] })
  const res = await app.get('/.well-known/security.txt')
  expect(await res.text()).toBe('Contact: mailto:security@example.com\nExpires: 2027-06-30T00:00:00.000Z\n')
})
```

`check()` and `requires()` are plain functions, so the tests call them directly with the context they read. A plugin calling another service stubs it with `app.stub(url, response)`: a request leaving the machine without one is refused and fails the test.

## Document it for agents

`llms.txt` at the package root is what a coding agent reads to use the plugin. `prunelle docs` and `prunelle mcp` search the `llms.txt` of every dependency an app's `package.json` declares, so an app that installs the plugin finds its options next to prunelle's own.

The first-party files follow one shape, and the template's does too:

- a `# <package> Reference` title, then one quoted line saying what the plugin does;
- `## Imports`: every export, by entry point;
- `## Setup`: the `prunelle.config.ts` that registers it, then one line per option with its default, and what `check()` and `requires()` report.

Keep it to what an agent cannot guess, and update it in the commit that changes an option.

## Publish it

```sh
bun test
bun publish
```

- `prunelle` is a peer dependency, so the app's own copy is the one the plugin runs on. Widen its range only once the tests pass on the newer version.
- The package exports its TypeScript sources (`"exports": { ".": "./src/index.ts" }`), as the first-party plugins do: Bun runs them as they are, and there is no build step to keep in sync.
- Name it `prunelle-<what it does>`, or `@<your scope>/prunelle-<what it does>`, and keep the `prunelle-plugin` keyword the template sets, so it can be found on npm.
- Avoid npm dependencies where Bun or the platform already has the API. A plugin talking to another plugin goes through a service key (`provide()` and `inject()`), never by importing that package.
