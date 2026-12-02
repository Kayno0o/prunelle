# __APP_NAME__

A prunelle plugin. Read `node_modules/prunelle/llms.txt` before writing code: it holds prunelle's whole API, the `PrunellePlugin` hooks included, for the version installed here.

## Workflow

- **Verify changes**: `bun test` (the plugin mounted on `tests/fixture` with `testApp` from `prunelle/test`) and `bun run check` (TypeScript).
- **Keep `llms.txt` current**: it is what an agent working on an app reads to use this plugin, and `prunelle docs` searches it. A change to an option or an export updates it in the same commit.
- **Report mistakes early**: a misused option throws from the factory, what may be intended is a `ctx.warn()` in `check()`, and what production cannot run without is a message from `requires()`. Each names the option and its fix.

@node_modules/prunelle/llms.txt
