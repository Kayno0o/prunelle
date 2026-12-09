// `Intl` formatters are costly to build and pure, so one per locale and options is kept.

/** A cache past this many entries starts over, so a locale or options an app takes from a visitor cannot grow it without bound. */
const MAX_ENTRIES = 256

export function cachedIntl<T, O extends object>(Ctor: new (locale: string, options?: O) => T): (locale: string, options?: O) => T {
  const cache = new Map<string, T>()
  return (locale, options) => {
    const key = options === undefined ? locale : `${locale}\0${JSON.stringify(options)}`
    let instance = cache.get(key)
    if (instance === undefined) {
      if (cache.size >= MAX_ENTRIES)
        cache.clear()
      instance = new Ctor(locale, options)
      cache.set(key, instance)
    }
    return instance
  }
}
