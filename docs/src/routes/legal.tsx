import { join } from 'node:path'
import { shareCard } from '@prunellejs/images/plugin'
import { Head } from 'prunelle'
import { RunningHead } from '../components/RunningHead'
import { DOCS_ROOT } from '../content'

export const prerender = true

// A private individual publishing without a business may keep their name and address off the notice (LCEN); the contact address and the host's details stay.
export default function LegalNotice() {
  const ogImage = shareCard({
    title: 'Legal notice',
    image: join(DOCS_ROOT, 'src/prunelle-card.svg'),
  })

  return (
    <>
      <Head>
        <title>Legal notice</title>
        <meta name="description" content="Who publishes prunelle.kaynooo.fr, how to reach them, and who serves the site." />
        <meta property="og:image" content={ogImage} />
      </Head>
      <RunningHead left="prunelle" right="Legal notice" />
      <article class="plates prose">
        <h1>Legal notice</h1>

        <section>
          <h2>Publisher</h2>
          <p>
            <strong>prunelle.kaynooo.fr</strong> is a personal, non-professional site. Its publisher is a private individual who, as French law allows a non-professional publisher, keeps their name and address off this page.
          </p>
          <p>
            Contact: <a href="mailto:contact@kaynooo.fr">contact@kaynooo.fr</a>
          </p>
        </section>

        <section>
          <h2>Host</h2>
          <p>
            The site is served through Cloudflare, Inc. (proxy and content delivery network), 101 Townsend St, San Francisco, CA 94107, United States, {'+1\u00A0(650)\u00A0319-8930'}.
          </p>
        </section>

        <section>
          <h2>Personal data</h2>
          <p>
            The pages set no cookie and load nothing from another site. Cloudflare sees each visitor's IP address in order to deliver the pages.
          </p>
        </section>
      </article>
    </>
  )
}
