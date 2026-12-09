// `@prunellejs/images` is split in a browser-safe `.` and a server-only `./plugin`: `prunelle check` names the new path of what moved (#439).

import { describe, expect, it } from 'bun:test'
import { checkProject } from '../src/cli/check'
import { useTempFixtures } from './helpers/fixtures'

const fixtures = useTempFixtures('prunelle-images-entries-')

describe('@prunellejs/images entry split (#439)', () => {
  it('warns on a plugin name imported from the browser-safe entry, with the new import path', async () => {
    const dir = fixtures.makeApp({
      'prunelle.config.ts': 'import { images, shareCard } from \'@prunellejs/images\'\nvoid shareCard\nexport default { compliance: { legalNotice: false }, plugins: [images()] }\n',
      'src/routes/index.tsx': 'export default function Home() { return <main>ok</main> }\n',
    }, { linkWorkspace: true })
    const res = await checkProject(dir, { skipTypecheck: true })
    const warning = res.warnings.find(w => w.startsWith('prunelle.config.ts:') && w.includes('@prunellejs/images/plugin'))
    expect(warning).toContain('images, shareCard')
    expect(warning).toContain('import { images, shareCard } from \'@prunellejs/images/plugin\'')
  })

  it('stays quiet for the names the browser-safe entry keeps', async () => {
    const dir = fixtures.makeApp({
      'prunelle.config.ts': 'import { images } from \'@prunellejs/images/plugin\'\nexport default { compliance: { legalNotice: false }, plugins: [images()] }\n',
      'src/routes/index.tsx': 'import { Picture, image } from \'@prunellejs/images\'\nvoid image\nexport default function Home() { return <main><Picture src="/a.png" alt="a" /></main> }\n',
    }, { linkWorkspace: true })
    const res = await checkProject(dir, { skipTypecheck: true })
    expect(res.warnings.filter(w => w.includes('@prunellejs/images/plugin'))).toEqual([])
  })
})
