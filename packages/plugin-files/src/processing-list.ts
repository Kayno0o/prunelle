// The files the plugin keeps, as `prunelle rgpd --draft` writes them into the privacy notice and the record of processing.

import type { ProcessingDeclaration } from 'prunelle/config'

export function filesProcessingList({ storeKind, defaultPublic }: { storeKind: string | undefined, defaultPublic: boolean }): ProcessingDeclaration[] {
  return [{
    name: 'Fichiers déposés',
    purpose: 'Garder les fichiers déposés sur le site, pour [à compléter : leur usage].',
    people: 'les personnes qui déposent des fichiers',
    data: ['les fichiers et ce qu\'ils contiennent', 'leur type, leur taille et leur date d\'envoi'],
    recipients: storeKind === 's3' ? ['le service de stockage compatible S3 qui garde les fichiers'] : [],
    security: [
      defaultPublic ? 'fichiers publics par défaut, les fichiers privés servis par des liens signés (HMAC-SHA256) qui expirent' : 'fichiers privés par défaut, servis par des liens signés (HMAC-SHA256) qui expirent',
      'type de chaque fichier vérifié sur son contenu, pas sur son nom',
    ],
  }]
}
