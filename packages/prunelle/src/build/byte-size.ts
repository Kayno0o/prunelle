// Sizes as `prunelle.config.ts` and `--max-js` take them, kept free of imports so the CLI reads them before it loads the build.

const SIZE_RE = /^(\d+(?:\.\d+)?)\s*(kb)?$/i

/** `40kb`, `40KB` or `40960` as bytes (a KB is 1024 bytes), or `undefined` when it is not a size. */
export function parseByteSize(raw: number | string): number | undefined {
  if (typeof raw === 'number')
    return Number.isFinite(raw) && raw >= 0 ? raw : undefined
  const match = SIZE_RE.exec(raw.trim())
  return match === null ? undefined : Math.round(Number(match[1]) * (match[2] === undefined ? 1 : 1024))
}
