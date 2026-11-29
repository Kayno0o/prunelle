// Brouillon de déclaration d'accessibilité RGAA 4.1.2 (Décret n° 2019-768) généré par `prunelle a11y --draft`.
// Les vérifications automatisées axe-core ne couvrent qu'une partie des 106 critères du RGAA 4.1.2 : le niveau de conformité vient de l'audit manuel (`--audit-date` et `--rate`).
// Remplacez chaque mention entre crochets avant publication : `prunelle check` signale celles qui restent.

import { join } from 'node:path'
import { shareCard } from '@prunellejs/images'
import { Head } from 'prunelle'
import { RunningHead } from '../components/RunningHead'
import { DOCS_ROOT } from '../content'

export const prerender = true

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
        <meta name="description" content="État de conformité de prunelle.kaynooo.fr au RGAA 4.1.2, résultats des tests et voies de recours." />
        <meta property="og:image" content={ogImage} />
      </Head>
      <RunningHead left="prunelle" right="Accessibilité" />
      <article lang="fr" class="plates prose">
        <h1>Déclaration d'accessibilité</h1>
        <p>
          <strong>prunelle</strong> s'engage à rendre ses sites internet, intranet, extranet et ses progiciels
          accessibles (et ses applications mobiles et mobilier urbain numérique) conformément à l'article 47 de la loi n° 2005-102
          du 11 février 2005.
        </p>
        <p>
          Cette déclaration d'accessibilité s'applique à <strong>https://prunelle.kaynooo.fr</strong>.
        </p>

        <section>
          <h2>État de conformité</h2>
          <p>
            <strong>https://prunelle.kaynooo.fr</strong> est <strong>non conforme</strong> avec le référentiel général d'amélioration de l'accessibilité (RGAA), version 4.1.2 en l'absence d'audit de conformité RGAA 4.1.2.
          </p>
        </section>

        <section>
          <h2>Résultats des tests</h2>
          <p>
            L'audit automatisé réalisé via <code>prunelle a11y</code> (axe-core 4.14.1, règles RGAA 4 d'axe-core et WCAG 2.1
            niveaux A et AA) a porté sur <strong>6</strong> pages et a relevé{' '}
            <strong>0</strong> violations automatisées.
          </p>
          <p>Aucun audit de conformité manuel RGAA 4.1.2 n'a encore été réalisé : seules les vérifications automatisées ci-dessus ont été menées.</p>
        </section>

        <section>
          <h2>Contenus non accessibles</h2>

          <h3>Non-conformités</h3>
          <p>
            {/* TODO: compléter avec les non-conformités relevées lors de l'audit manuel RGAA 4.1.2 */}
            Aucune non-conformité n'a été détectée par l'audit automatisé axe-core.
          </p>

          <h3>Dérogations pour charge disproportionnée</h3>
          <p>
            {/* TODO: lister ici les éventuelles dérogations justifiées */}
            Aucune.
          </p>

          <h3>Contenus non soumis à l'obligation d'accessibilité</h3>
          <p>
            {/* TODO: lister ici les contenus tiers ou archives hors périmètre */}
            Aucun.
          </p>
        </section>

        <section>
          <h2>Établissement de cette déclaration d'accessibilité</h2>
          <p>
            Cette déclaration a été établie le <time dateTime="2026-11-29">29 novembre 2026</time>.
          </p>

          <h3>Technologies utilisées pour la réalisation du site</h3>
          <ul>
            <li>HTML5</li>
            <li>CSS</li>
            <li>JavaScript</li>
            <li>Prunelle</li>
          </ul>

          <h3>Environnement de test</h3>
          <p>
            Les vérifications de restitution de contenus ont été réalisées dans l'environnement suivant :
          </p>
          <ul>
            <li>Navigateur : Chromium (headless via Playwright)</li>
            <li>Moteur d'analyse : axe-core 4.14.1</li>
            {/* TODO: ajouter les combinaisons navigateur et lecteur d'écran de l'audit manuel (ex. Firefox + NVDA, Safari + VoiceOver) */}
          </ul>

          <h3>Outils pour évaluer l'accessibilité</h3>
          <ul>
            <li><code>prunelle a11y</code> (axe-core 4.14.1)</li>
            <li><code>prunelle check</code> (vérifications statiques RGAA sur le JSX)</li>
          </ul>

          <h3>Pages du site ayant fait l'objet de la vérification de conformité</h3>
          <ul>
            <li><code>/</code> (0 violation automatisée)</li>
            <li><code>/docs/core/compliance-and-consent</code> (0 violation automatisée)</li>
            <li><code>/docs/getting-started/introduction</code> (0 violation automatisée)</li>
            <li><code>/docs/getting-started/quickstart</code> (0 violation automatisée)</li>
            <li><code>/docs/production/benchmarks</code> (0 violation automatisée)</li>
            <li><code>/grammars</code> (0 violation automatisée)</li>
          </ul>
        </section>

        <section>
          <h2>Retour d'information et contact</h2>
          <p>
            Si vous n'arrivez pas à accéder à un contenu ou à un service, vous pouvez contacter le responsable de{' '}
            <strong>https://prunelle.kaynooo.fr</strong> pour être orienté vers une alternative accessible ou obtenir le contenu sous une autre forme.
          </p>
          <ul>
            <li>Ouvrir un ticket sur <a href="https://github.com/Kayno0o/prunelle/issues">le dépôt GitHub de prunelle</a></li>
          </ul>
        </section>

        <section>
          <h2>Voies de recours</h2>
          <p>
            Cette procédure est à utiliser dans le cas suivant : vous avez signalé au responsable du site internet un défaut
            d'accessibilité qui vous empêche d'accéder à un contenu ou à un des services du portail et vous n'avez pas obtenu
            de réponse satisfaisante.
          </p>
          <ul>
            <li>
              <a href="https://formulaire.defenseurdesdroits.fr/">Écrire un message au Défenseur des droits</a>
            </li>
            <li>
              <a href="https://www.defenseurdesdroits.fr/saisir/delegues">Contacter le délégué du Défenseur des droits dans votre région</a>
            </li>
            <li>
              Envoyer un courrier par la poste (gratuit, ne pas mettre de timbre) : Défenseur des droits, Libre réponse 71120, 75342 Paris CEDEX 07.
            </li>
          </ul>
        </section>
      </article>
    </>
  )
}
