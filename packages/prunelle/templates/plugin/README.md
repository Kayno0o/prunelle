# __APP_NAME__

A [prunelle](https://prunelle.kaynooo.fr) plugin serving `/.well-known/security.txt`.

```sh
bun add __APP_NAME__
```

```ts
// prunelle.config.ts
import { defineConfig } from 'prunelle/config'
import { securityTxt } from '__APP_NAME__'

export default defineConfig({ plugins: [securityTxt({ contact: 'mailto:security@example.com', expires: '2027-06-30' })] })
```

`llms.txt` documents the options for coding agents, and `prunelle docs` searches it in any app that installs the plugin.

## Developing

```sh
bun install
bun test
bun run check
```

The tests mount the plugin on the app in `tests/fixture` with `testApp` from `prunelle/test`, in-process and with no port bound. [Writing a plugin](https://prunelle.kaynooo.fr/docs/production/writing-a-plugin) covers each hook and how to publish.
