import { createDb } from '@prunellejs/db'
import schema from '../db/schema'

// Queries the `store` of prunelle.config.ts; the files of db/migrations apply at start, or with `prunelle db migrate`.
export const db = createDb({ schema })
