// Waiting on a condition rather than a wall-clock bound, so a busy machine slows a test without failing it (#512).

/** Polls `check` every 10 ms until it holds or `timeoutMs` passes, then returns either way: the assertion after it says what was missing. */
export async function until(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (!await check() && performance.now() < deadline)
    await Bun.sleep(10)
}
