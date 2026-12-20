// Service key and interface for the cross-process shared store, kept separate from `shared-store.ts` so apps without `store` do not bundle `bun:sql`/`bun:sqlite`.

import type { SQL } from 'bun'
import { serviceKey } from '../plugins/services'

export interface SharedStore {
  readonly kind: 'sqlite' | 'postgres'
  /** The SQLite file, for a plugin that opens it itself (auth, jobs); `undefined` on Postgres. */
  readonly file: string | undefined
  readonly sql: SQL
  /** Counts `cost` hits (default 1) of `key` together unless they would pass `max` within the window; returns 0, or the whole seconds until they would pass. */
  hit(scope: string, key: string, max: number, windowMs: number, cost?: number): Promise<number>
  /** The seconds `hit` would answer, counting nothing. */
  peek(scope: string, key: string, max: number, windowMs: number): Promise<number>
  /** Hands `payload` to the subscribers of `channel` in every other process, as they read it: the caller acts on it in its own process itself. */
  publish(channel: string, payload: string): Promise<void>
  /** Returns the unsubscribe. */
  subscribe(channel: string, onMessage: (payload: string) => void): () => void
  close(): Promise<void>
}

export const SHARED_STORE = serviceKey<SharedStore>('prunelle.store')
