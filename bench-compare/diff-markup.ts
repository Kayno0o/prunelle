// Shows where two apps' visible markup first differs: `bun bench-compare/diff-markup.ts kay / [prunelle]`.
import { isApp } from './apps'
import { serverHtml, visibleMarkup } from './markup'

const [app, path = '/', reference = 'prunelle'] = Bun.argv.slice(2)

if (!isApp(app) || !isApp(reference))
  throw new Error('usage: bun bench-compare/diff-markup.ts <app> [path] [reference app]')

const mine = visibleMarkup(await serverHtml(app, path), app)
const theirs = visibleMarkup(await serverHtml(reference, path), reference)
const at = [...mine].findIndex((char, index) => char !== theirs[index])

console.log(at === -1 ? 'same' : `${app}: ${mine.slice(Math.max(0, at - 80), at + 160)}\n${reference}: ${theirs.slice(Math.max(0, at - 80), at + 160)}`)
