// A promise or stream whose failure nobody can act on: a body cancelled after the answer is known, a read already raced out. Named here so the intent stays in code, not in an empty handler.

function ignoreRejection(): void {}

/** Marks a promise whose rejection nobody awaits as handled, so it never surfaces as an unhandled rejection. */
export function markHandled(promise: Promise<unknown>): void {
  promise.then(undefined, ignoreRejection)
}

/** Cancels a body or reader and waits for it, whatever the outcome: the stream is already past use. */
export function cancelQuietly(source: { cancel: () => Promise<void> } | null): Promise<void> {
  return (source?.cancel() ?? Promise.resolve()).then(undefined, ignoreRejection)
}
