// What `bun run bench:weight --check` compares: the committed baseline, and the figures recorded at the last release tag.

export type Weights = Record<string, Record<string, number>>

export const TOLERANCE = 100
/** A commit message line `Weight-change: <why>` between the last tag and HEAD lets the figures differ from the tag's. */
export const ESCAPE_TRAILER = /^Weight-change:[ \t]*\S/m

export interface Comparison {
  lines: string[]
  grown: string[]
  gone: string[]
}

// One line per page whose weight moved, was added or went away; `grown` and `gone` hold the pages that grew past the tolerance or left.
export function compare(baseline: Weights, current: Weights): Comparison {
  const lines: string[] = []
  const grown: string[] = []
  const gone: string[] = []
  for (const app of new Set([...Object.keys(baseline), ...Object.keys(current)])) {
    const was = baseline[app] ?? {}
    const now = current[app] ?? {}
    for (const page of new Set([...Object.keys(was), ...Object.keys(now)])) {
      const before = was[page]
      const after = now[page]
      if (before === after)
        continue
      const name = `${app} ${page}`
      if (before === undefined)
        lines.push(`${name}: new, ${after} B`)
      else if (after === undefined) {
        lines.push(`${name}: gone, was ${before} B`)
        gone.push(`${name} is gone`)
      }
      else {
        lines.push(`${name}: ${before} B -> ${after} B (${after > before ? '+' : ''}${after - before} B)`)
        // A page at 0 B has no tolerance: a static page that ships any JS is a regression whatever its size.
        if (after - before > (before === 0 ? 0 : TOLERANCE))
          grown.push(`${name} grew ${after - before} B${before === 0 ? ' from 0 B' : ''}`)
      }
    }
  }
  return { lines, grown, gone }
}

async function git(args: string[], cwd: string): Promise<string | undefined> {
  const proc = Bun.spawn(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
  const out = await new Response(proc.stdout).text()
  return await proc.exited === 0 ? out : undefined
}

export interface TagReference {
  tag: string
  weights: Weights
  /** True when a commit since the tag carries a `Weight-change:` line. */
  escaped: boolean
}

/** The last tag's recorded figures and whether a commit since then explains a change; undefined when no tag or no figures exist there. */
export async function tagReference(cwd: string, file: string): Promise<TagReference | undefined> {
  const tag = (await git(['describe', '--tags', '--abbrev=0'], cwd))?.trim()
  if (tag === undefined || tag === '')
    return undefined
  const recorded = await git(['show', `${tag}:${file}`], cwd)
  if (recorded === undefined)
    return undefined
  const messages = await git(['log', `${tag}..HEAD`, '--format=%B'], cwd)
  return { tag, weights: JSON.parse(recorded) as Weights, escaped: ESCAPE_TRAILER.test(messages ?? '') }
}
