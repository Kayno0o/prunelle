// Browser-safe module-local bridge for `currentRequest()` inside standalone AOT binaries (avoids `globalThis` slots that defeat Bun 1.5 AOT type inference).

export interface StandaloneRequestBridge {
  ctx: {
    url: URL
    cookies: { get(name: string): string | undefined }
  }
}

let reader: (() => StandaloneRequestBridge | undefined) | undefined

export function setStandaloneRequestReader(fn: () => StandaloneRequestBridge | undefined): void {
  reader = fn
}

export function getStandaloneRequest(): StandaloneRequestBridge | undefined {
  return reader?.()
}
