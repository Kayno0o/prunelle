---
title: Upgrading from kay
description: Move an app written for kay v2 (@kayjs/kay) onto Prunelle with one command, and what changes for its users.
section: production
order: 7
---

Prunelle is kay v2 under a new name. The API is identical, so an app written for kay v2 moves over with one command run in its folder:

```bash
bunx @prunellejs/upgrade
```

The migration is its own one-shot package, so it is not part of every app's install. `prunelle upgrade` only prints this command. It rewrites the app in place, then runs `bun install` (pass `--no-install` to install later). Commit your app first so the migration reads as one clean diff.

Run from the root of a Bun workspace, it rewrites every workspace package that depends on kay v2 and installs once at the root. Packages already on Prunelle are re-checked so a second run catches anything an earlier version missed. Packages on kay v1 (`@kayjs/kay` 1.x) are left untouched with a note: the tool migrates kay v2 apps only. A folder that is neither on kay nor on Prunelle, has no `kay.config.ts` and holds no such workspace package is refused before anything is written.

## What it rewrites

- **Dependencies**: `@kayjs/kay` becomes `prunelle` and each `@kayjs/<name>` becomes `@prunellejs/<name>` (including kay v2 npm aliases such as `"kay": "npm:@kayjs/kay@^2..."`), all pinned to the current Prunelle version. `kay` commands in `package.json` `scripts` become `prunelle`.
- **Config file**: `kay.config.ts` moves to `prunelle.config.ts`.
- **Imports & symbols**: `@kayjs/kay/server` (and kay v2 aliases like `kay/server`) become `prunelle/server`, and kay-prefixed types and bindings rename in place (`KayPlugin` → `PrunellePlugin`, `KayLocals` → `PrunelleLocals`, including `declare module` blocks). Exported or colliding names keep their old spelling as an alias. Files under `public/` (or `publicDir`) stay untouched.
- **Browser wire names**: `data-kay-*` attributes, `<kay-island>` / `<kay-s>` tags, `/_kay/` paths, `x-kay-*` headers, `kay:navigate` / `kay:region` / `kay:consent` events, `kay_session` / `kay_consent` cookies, and `@prunellejs/ui` `@layer kui` / `.kui-sr-only` / `data-kui-fallback` / `UI_KUI_LAYER_SERVICE` names update to their `pru` / `UI_LAYER_SERVICE` spellings (`data-pru-*`, `pru-island`, `/_pru/`, `@layer pru-ui`, `.pru-sr-only`).
- **Build & CI files**: `tsconfig.json`, `bunfig.toml`, `.gitignore` (ensuring `.prunelle-cache/` is ignored), `Dockerfile`, `Justfile`, `Makefile`, compose files, and Forgejo/Gitea/GitHub workflows update to Prunelle's package, CLI, config, and cache names. In these files `kay` becomes `prunelle` only where it runs the CLI (after `bunx`, `bun` or `npx`, or before one of its commands), so a user or a runner label named `kay` stays.
- **Moved names**: `images`, `shareCard` and the other server-only names of `@prunellejs/images` move to an import from `@prunellejs/images/plugin`, leaving `<Picture>` and `image()` where they are.
- **Agent instructions**: `AGENTS.md` and `CLAUDE.md` update to point coding agents at `node_modules/prunelle/llms.txt`.

It also removes stale `.kay-cache` and `.kay-dev` build folders. A symbolic link is never followed, so a file outside the app is never rewritten.

## What changes for users

Because the session and consent cookie names change (`pru_session`, `pru_consent`), signed-in users sign in once after deploy and visitors answer the consent prompt again.

Accounts are preserved automatically: the first time `sqliteAuthStore()` opens a database created by kay, it renames `kay_auth_*` tables to `prunelle_auth_*`, keeping every user and OAuth link intact.

## What stays manual

Any import Prunelle cannot serve (such as a removed export or `@kayjs/kay/dom`) is printed with its file and line, and the command exits `1`. The same goes for an option `seo()` no longer reads (`redirects`, `favicon`, `fonts`, `manifest`): each is named with its line and the place to move it to. Fix those imports, then run `prunelle check`. Until then, `prunelle build` refuses any `@kayjs/*` import and prints the Prunelle spelling so an app cannot mix both.
