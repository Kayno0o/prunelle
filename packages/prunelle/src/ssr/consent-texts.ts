// The default texts of <ConsentBanner> and <ConsentPreferences>, in the language of the app's `lang`.

export interface ConsentDefaults {
  title: string
  /** The sentence of the banner, given the labels of the categories it asks about. */
  body: (labels: string) => string
  policy: string
  accept: string
  refuse: string
  save: string
  choose: string
  legend: string
}

const ENGLISH: ConsentDefaults = {
  title: 'Cookies',
  body: labels => `This site would like to set cookies for: ${labels}. You can accept or refuse them, and change your mind at any time.`,
  policy: 'Cookie policy',
  accept: 'Accept all',
  refuse: 'Refuse all',
  save: 'Save my choices',
  choose: 'Choose',
  legend: 'Cookies by purpose',
}

const FRENCH: ConsentDefaults = {
  title: 'Cookies',
  body: labels => `Ce site souhaite déposer des cookies pour : ${labels}. Vous pouvez les accepter ou les refuser, et changer d'avis à tout moment.`,
  policy: 'Politique de cookies',
  accept: 'Tout accepter',
  refuse: 'Tout refuser',
  save: 'Enregistrer mes choix',
  choose: 'Choisir',
  legend: 'Cookies par finalité',
}

/** French for `fr`, `fr-CA` and the like, English for any other language. */
export function consentDefaults(lang: string): ConsentDefaults {
  return lang.split('-', 1)[0]!.toLowerCase() === 'fr' ? FRENCH : ENGLISH
}
