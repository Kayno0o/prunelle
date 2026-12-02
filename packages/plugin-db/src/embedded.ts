// The migrations a `--compile` binary carries, by folder relative to the app root: the compile fills this module in (`embedMigrations` in index.ts), and anything else reads the folder on disk.

import type { Migration } from './migrations'

export const embeddedMigrations: Readonly<Record<string, readonly Migration[]>> = {}
