---
title: "@prunellejs/db"
description: SQL through Bun.SQL on SQLite or Postgres, plain .sql migrations, and personal columns exported, erased and purged for the RGPD.
section: plugins
order: 14
---

**Tier: experimental.** It may break in any minor release until it has been hardened, and `prunelle check` says so in each app using it ([tiers](/docs/plugins/ecosystem#tiers)).

`@prunellejs/db` gives an app its database without a query language of its own. Queries are Bun's tagged templates, migrations are `.sql` files, and a short `db/schema.ts` says what SQL cannot: which columns are personal and why, whose rows they are, and how long they are kept. From that, `@prunellejs/auth` exports and erases a user's rows with their account, old rows are purged every day, and `prunelle rgpd --draft` lists the columns in the record of processing. It has no npm dependency.

## Setup

```ts
// src/db.ts
import { createDb } from '@prunellejs/db'
import schema from '../db/schema'

export const db = createDb({ schema })
```

```ts
// prunelle.config.ts
import { defineConfig } from 'prunelle/config'
import { db } from './src/db'

export default defineConfig({
  store: 'data/app.db',
  plugins: [db],
})
```

| Option | Default | Purpose |
| :--- | :--- | :--- |
| `url` | the app's `store`, else `':memory:'` | A SQLite file (resolved against the app root, its folder created), a `postgres://` URL, or `':memory:'`. A production start refuses an in-memory database. |
| `migrations` | `'db/migrations'` | The folder of `.sql` migrations, resolved against the app root. |
| `schema` | none | What `defineSchema()` returns. |

Left without `url`, the plugin shares the connection of the app's [`store`](/docs/production/deploy-and-compile#several-processes-one-store), so a SQLite file or a Postgres URL set once serves rate limits, auth, jobs and the app's own tables. On SQLite it sets `busy_timeout = 5000`, `foreign_keys = on` (which SQLite leaves off, so a `references` holds as it does on Postgres), and WAL mode on any file-backed database (`url` or shared `store`). The server also registers a `@prunellejs/db` check on `/_pru/health` (`select 1`) so an unreachable database turns the probe `503`.

## Queries

`db.sql` is Bun's SQL client, `Bun.SQL`, on that connection. Values are bound, never spliced into the text, and the caller types the rows:

```ts
interface Note { id: number, body: string, created_at: number }

const notes: Note[] = await db.sql`select id, body, created_at from notes where user_id = ${user.id} order by created_at desc`
await db.sql.begin(async (tx) => {
  await tx`delete from drafts where note_id = ${id}`
  await tx`delete from notes where id = ${id}`
})
```

`db.sql` works once the server runs: in actions, routes, `load()`, jobs and `testApp()`. Called at a module's top level while it loads, it throws.

## Migrations

```sql
-- db/migrations/001_notes.sql
create table notes (
  id integer primary key,
  user_id text not null,
  body text not null,
  created_at bigint not null
);
create index notes_user on notes (user_id);
```

The server applies the pending files at start, in name order, each in a transaction of its own, and records them in `prunelle_migrations`. A file that fails leaves nothing of it applied and stops the ones after it. On SQLite, a file that rebuilds a table other tables reference starts with `PRAGMA foreign_keys = OFF;`: prunelle then runs it with the keys off, still in its one transaction, fails it if `PRAGMA foreign_key_check` finds a broken reference anywhere in the database, one left by an earlier write included, and turns the keys back on. The pragma counts only outside a comment. Two processes starting at once apply each file once. A file edited after it was applied stops the start, naming it: write the change as a new file instead. A `--compile` binary carries the migrations the build saw and applies them wherever it starts; any other start reads the folder.

To apply them ahead of a deploy, or to see where a database stands:

```sh
prunelle db migrate
prunelle db status
```

Both use `url`, or the `store` of `prunelle.config.ts`, and apply the same SQLite pragmas (`busy_timeout`, `foreign_keys`, and WAL) before running so migrating against a live database waits for locks and enforces foreign keys.

## Personal data

```ts
// db/schema.ts
import { defineSchema } from '@prunellejs/db'

export default defineSchema({
  notes: {
    owner: 'user_id',
    personal: { body: 'le texte des notes' },
    purpose: 'Garder les notes que vous écrivez.',
    retention: { column: 'created_at', days: 365 },
  },
})
```

| Key | Effect |
| :--- | :--- |
| `owner` | The column holding auth's user id. Composes with other plugins registering user data (such as `@prunellejs/files`): the account export (`GET /auth/me/export`, `auth.exportUser()`) adds the user's rows under `data.notes`, and the deletion (`POST /auth/me/delete`, `auth.deleteUser()`) deletes them first, in one transaction, tables in the reverse of the schema's order. If that fails, the account stays. |
| `personal` | The personal columns, each with what it holds, in French as the record of processing is. Requires `purpose`. |
| `purpose` | What the data is for (la finalité), in French. |
| `name`, `people`, `legalBasis` | The processing's name in the record (default: the table's), whose data it is (default with `owner`: the people who have an account), and its RGPD art. 6 basis. Left out, the draft marks them `[à compléter]`. |
| `retention` | Rows whose `column` is older than `days` are deleted every day: by a `@prunellejs/jobs` schedule at 03:00 UTC when jobs is registered, else by each process a minute after it starts and every 24 hours. The column holds milliseconds or a date text on SQLite, a timestamp or milliseconds on Postgres; a number below 1e11 is epoch seconds: that table's purge deletes nothing until it is fixed, the other tables are still purged, and the purge then throws naming the row. |

The start fails on a column the schema names that the migrations did not create, naming it. `prunelle check` warns about a table with personal columns but no `owner` and no `retention`, since nothing would ever export, erase or purge its rows. `prunelle rgpd --draft` writes one processing per table with `personal` columns into the privacy notice and the record of processing.
