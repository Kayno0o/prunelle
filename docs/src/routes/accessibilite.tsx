// Accessibility statement (RGAA 4.1.2, décret n° 2019-768), from the audit of 30/11/2026 tracked in kaynooo/prunelle#325.
// Re-run the audit and update the rate, the date and the sample when the site's templates change.

import { join } from 'node:path'
import { shareCard } from '@prunellejs/images/plugin'
import { Head } from 'prunelle'
import { RunningHead } from '../components/RunningHead'
import { DOCS_ROOT } from '../content'

export const prerender = true
export const lang = 'fr'

const SAMPLE = [
  { label: 'Accueil', href: '/' },
  { label: 'Introduction', href: '/docs/getting-started/introduction' },
  { label: 'Démarrage rapide', href: '/docs/getting-started/quickstart' },
  { label: 'Benchmarks', href: '/docs/production/benchmarks' },
  { label: 'Documentation de @prunellejs/ui', href: '/docs/plugins/ui' },
  { label: 'Conformité et consentement', href: '/docs/core/compliance-and-consent' },
  { label: 'Démonstration des grammaires', href: '/grammars' },
  { label: 'Mentions légales', href: '/legal' },
  { label: 'Déclaration d\'accessibilité', href: '/accessibilite' },
] as const

export default function Accessibilite() {
  const ogImage = shareCard({
    title: 'Déclaration d\'accessibilité',
    badge: 'RGAA 4.1.2',
    image: join(DOCS_ROOT, 'src/prunelle-card.svg'),
  })

  return (
    <>
      <Head>
        <title>Déclaration d'accessibilité</title>
        <meta name="description" content="prunelle.kaynooo.fr est totalement conforme au RGAA 4.1.2 : résultats de l'audit du 30 novembre 2026, contact et voies de recours." />
        <meta property="og:image" content={ogImage} />
      </Head>
      <RunningHead left="prunelle" right="Accessibilité" />
      <article class="plates prose">
        <h1>Déclaration d'accessibilité</h1>
        <p>
          Le site <strong>https://prunelle.kaynooo.fr</strong> vise la conformité au référentiel général d'amélioration de l'accessibilité (RGAA), qui applique en France l'article 47 de la loi n° 2005-102 du 11 février 2005.
          Cette déclaration porte sur l'ensemble du site.
        </p>

        <section>
          <h2>État de conformité</h2>
          <p>
            <strong>https://prunelle.kaynooo.fr</strong> est <strong>totalement conforme</strong> au RGAA, version 4.1.2.
          </p>
        </section>

        <section>
          <h2>Résultats des tests</h2>
          <p>
            L'audit de conformité réalisé en interne le <time dateTime="2026-11-30">30 novembre 2026</time> montre que 100 % des critères du RGAA 4.1.2 sont respectés : les 59 critères applicables au site sont conformes, et 47 des 106 critères ne s'appliquent pas, car le site n'a ni image, ni cadre, ni vidéo, ni son, et aucun formulaire n'y envoie de données.
          </p>
          <p>
            Le premier passage du 30 novembre avait relevé 15 critères non conformes, dont les contrastes de boutons au survol, les en-têtes des tableaux, la langue de cette page et les messages de statut. Ils ont été corrigés avant la publication de cette déclaration.
          </p>
        </section>

        <section>
          <h2>Contenus non accessibles</h2>
          <h3>Non-conformités</h3>
          <p>Aucune.</p>
          <h3>Dérogations pour charge disproportionnée</h3>
          <p>Aucune.</p>
          <h3>Contenus non soumis à l'obligation d'accessibilité</h3>
          <p>Aucun.</p>
        </section>

        <section>
          <h2>Établissement de cette déclaration d'accessibilité</h2>
          <p>
            Cette déclaration a été établie le <time dateTime="2026-11-30">30 novembre 2026</time>.
          </p>

          <h3>Technologies utilisées pour la réalisation du site</h3>
          <ul>
            <li>HTML5</li>
            <li>CSS</li>
            <li>JavaScript</li>
          </ul>

          <h3>Environnement de test</h3>
          <p>Les vérifications de restitution de contenus ont été réalisées avec :</p>
          <ul>
            <li>Firefox et le lecteur d'écran Orca, sous Linux ;</li>
            <li>Chromium 156, au clavier seul, en thème clair et sombre, et à 320 pixels de large.</li>
          </ul>

          <h3>Outils pour évaluer l'accessibilité</h3>
          <ul>
            <li>axe-core 4.14.1, avec ses règles RGAA 4 et WCAG 2.2 niveaux A et AA ;</li>
            <li>le validateur HTML du W3C (Nu Html Checker) ;</li>
            <li><code>prunelle check</code>, qui vérifie les règles RGAA sur le code des pages ;</li>
            <li>la mesure des contrastes dans le navigateur, états de survol et de focus compris.</li>
          </ul>

          <h3>Pages du site ayant fait l'objet de la vérification de conformité</h3>
          <ul>
            {SAMPLE.map(page => <li><a href={page.href}>{page.label}</a></li>)}
            <li>La page d'erreur 404</li>
            <li>La recherche, présente sur chaque page (touches Ctrl et K)</li>
          </ul>
        </section>

        <section>
          <h2>Retour d'information et contact</h2>
          <p>
            Si vous n'arrivez pas à accéder à un contenu ou à un service, écrivez au responsable du site pour être orienté vers une alternative accessible ou obtenir le contenu sous une autre forme :
          </p>
          <ul>
            <li>par courriel : <a href="mailto:contact@kaynooo.fr">contact@kaynooo.fr</a> ;</li>
            <li>en ouvrant un ticket sur <a href="https://github.com/Kayno0o/prunelle/issues">le dépôt GitHub de prunelle</a>.</li>
          </ul>
        </section>

        <section>
          <h2>Voies de recours</h2>
          <p>
            Si vous avez signalé au responsable du site un défaut d'accessibilité qui vous empêche d'accéder à un contenu ou à un service, et que vous n'avez pas obtenu de réponse satisfaisante, vous pouvez :
          </p>
          <ul>
            <li>
              <a href="https://formulaire.defenseurdesdroits.fr/">écrire un message au Défenseur des droits</a> ;
            </li>
            <li>
              <a href="https://www.defenseurdesdroits.fr/saisir/delegues">contacter le délégué du Défenseur des droits dans votre région</a> ;
            </li>
            <li>
              envoyer un courrier par la poste (gratuit, sans timbre) : Défenseur des droits, Libre réponse 71120, 75342 Paris CEDEX 07.
            </li>
          </ul>
        </section>
      </article>
    </>
  )
}
