import { defineSchema } from '@prunellejs/db'

// What SQL cannot say: which columns are personal and why, and whose rows they are. Auth exports and erases a user's notes with their account, and `prunelle rgpd --draft` lists them.
export default defineSchema({
  notes: {
    owner: 'user_id',
    personal: { body: 'le texte des notes' },
    purpose: 'Garder les notes que vous écrivez.',
    legalBasis: 'Exécution du contrat (RGPD art. 6.1.b).',
  },
})
