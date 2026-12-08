// prunelle ships at most one minor every two weeks (#502): `scripts/version.ts` refuses a minor or a major cut sooner, unless PRUNELLE_EARLY_MINOR=<why> says why it cannot wait, and refuses a patch over a commit announcing a breaking change (#498).

/** A commit message line `BREAKING CHANGE: <why>` (or `BREAKING-CHANGE:`), which `ft release notes` lists under Breaking and `scripts/api-surface.ts` asks for when a stable export breaks. */
export const BREAKING_TRAILER = /^BREAKING[ -]CHANGE:[ \t]*\S/m

const MIN_DAYS = 14
const DAY_MS = 86_400_000
const MINOR_TAG_RE = /^v\d+\.\d+\.0$/

export interface MinorTag { tag: string, date: Date }

/** The newest minor among `git tag --sort=-creatordate --format='%(refname:short) %(creatordate:iso-strict)'` lines. */
export function lastMinorTag(lines: readonly string[]): MinorTag | undefined {
  for (const line of lines) {
    const [tag = '', date = ''] = line.split(' ')
    if (MINOR_TAG_RE.test(tag))
      return { tag, date: new Date(date) }
  }
  return undefined
}

/** Why a minor cut at `now` is refused, or undefined when two weeks have passed since `last`. */
export function minorRefusal(last: MinorTag | undefined, now: Date): string | undefined {
  if (last === undefined || now.getTime() - last.date.getTime() >= MIN_DAYS * DAY_MS)
    return undefined
  const day = (d: Date): string => d.toISOString().slice(0, 10)
  return `prunelle ships at most one minor every two weeks: ${last.tag} was tagged on ${day(last.date)}, so the next minor can ship from ${day(new Date(last.date.getTime() + MIN_DAYS * DAY_MS))}. Batch the breaking changes until then, or set PRUNELLE_EARLY_MINOR=<why> for one that cannot wait.`
}

/** Why a patch cut after `lastTag` is refused: a commit since then, whose messages are `log`, announced a breaking change, which only a minor may ship. */
export function patchRefusal(lastTag: string, log: string): string | undefined {
  if (!BREAKING_TRAILER.test(log))
    return undefined
  return `a commit since ${lastTag} carries a BREAKING CHANGE line, and a breaking change ships only in a minor: cut \`just minor\` instead.`
}
