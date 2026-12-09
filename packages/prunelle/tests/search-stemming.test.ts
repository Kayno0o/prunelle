// #443: the stemmer follows the language of the index, so English words are not cut as French ones and the query and the index always agree.

import type { SearchDocument } from '@prunellejs/search'
import { buildLocaleIndexes, buildSearchIndex, highlightMatches, queryIndex } from '@prunellejs/search'
import { describe, expect, it } from 'bun:test'

function doc(url: string, body: string, locale: string): SearchDocument {
  return { url, title: url.slice(1), headings: [], body, locale }
}

const urls = (index: ReturnType<typeof buildSearchIndex>, query: string): string[] => queryIndex(index, query).map(hit => hit.url).sort()

describe('search stemming follows the language of the index (#443)', () => {
  const english = buildSearchIndex([
    doc('/a', 'The header row of the table.', 'en'),
    doc('/b', 'A heading about trees.', 'en'),
    doc('/c', 'Run the servers behind a proxy.', 'en'),
    doc('/d', 'Serving customers all day.', 'en'),
    doc('/e', 'Read the stories of the old town.', 'en'),
    doc('/f', 'Un cheval et des chevaux.', 'en'),
  ])

  it('does not turn header into head or server into serv in English', () => {
    expect(urls(english, 'header')).toEqual(['/a'])
    expect(urls(english, 'server')).toEqual(['/c'])
  })

  it('still matches English plurals and -y/-ies', () => {
    expect(urls(english, 'servers')).toEqual(['/c'])
    expect(urls(english, 'story')).toEqual(['/e'])
  })

  it('applies no French rule to English', () => {
    expect(urls(english, 'chevaux')).toEqual(['/f'])
    expect(urls(english, 'cheval')).toEqual(['/f'])
    const onlyPlural = buildSearchIndex([doc('/x', 'Des chevaux.', 'en')])
    expect(urls(onlyPlural, 'cheval')).toEqual([])
  })

  it('keeps French plurals and feminine forms in a French index, regional tags included', () => {
    for (const locale of ['fr', 'fr-CA']) {
      const french = buildSearchIndex([doc('/x', 'Des chevaux et des composants accessibles.', locale), doc('/y', 'Le cheval.', locale)])
      expect(urls(french, 'cheval')).toEqual(['/x', '/y'])
      expect(urls(french, 'composant')).toEqual(['/x'])
      expect(urls(french, 'accessible')).toEqual(['/x'])
    }
  })

  it('stems nothing for a language it does not know', () => {
    const german = buildSearchIndex([doc('/x', 'Die servers laufen.', 'de')])
    expect(urls(german, 'server')).toEqual(['/x'])
    expect(urls(german, 'servers')).toEqual(['/x'])
    const other = buildSearchIndex([doc('/y', 'Run the server.', 'de')])
    expect(urls(other, 'servers')).toEqual([])
  })

  it('keeps marking inflected forms when no language is given, as before 0.11.4', () => {
    const marked = (text: string, query: string): string[] => highlightMatches(text, query).filter(part => part.match).map(part => part.text)
    expect(marked('Run the server now', 'servers')).toEqual(['server'])
    expect(marked('Des chevaux ici', 'cheval')).toEqual(['chevaux'])
  })

  it('highlights inflected forms with the language it is given', () => {
    expect(highlightMatches('Run the server now', 'servers', 'en')).toEqual([
      { text: 'Run the ', match: false },
      { text: 'server', match: true },
      { text: ' now', match: false },
    ])
    expect(highlightMatches('A heading, a header', 'header', 'en').filter(part => part.match).map(part => part.text)).toEqual(['header'])
  })

  it('uses each locale\'s own stemmer when one build holds several languages', () => {
    const indexes = buildLocaleIndexes([
      doc('/en/a', 'A heading about trees.', 'en'),
      doc('/fr/a', 'Un en-tête et des chevaux.', 'fr'),
    ])
    expect(urls(indexes.get('en')!, 'header')).toEqual([])
    expect(urls(indexes.get('fr')!, 'cheval')).toEqual(['/fr/a'])
  })
})
