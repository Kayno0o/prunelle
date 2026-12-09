// Browser-safe Web Push helpers for islands (`@prunellejs/pwa/client`).
// Zero server, Node, or Bun imports.

import type { PushSubscriptionData } from './types'

export type { PushSubscriptionData, PushSubscriptionKeys } from './types'

export interface SubscribePushOptions {
  /** Base64url VAPID public key. When omitted, fetched from `publicKeyPath` (default: `'/_pru/pwa/vapid'`). */
  publicKey?: string | undefined
  /** Endpoint returning `{ publicKey }` when `publicKey` is not provided (default: `'/_pru/pwa/vapid'`). */
  publicKeyPath?: string | undefined
  /** Passed to `pushManager.subscribe` (default: `true`). */
  userVisibleOnly?: boolean | undefined
  /** Call `Notification.requestPermission()` when permission is `'default'` (default: `true`). */
  requestPermission?: boolean | undefined
}

const DEFAULT_VAPID_PATH = '/_pru/pwa/vapid'

function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const cleaned = base64Url.trim().replace(/-/g, '+').replace(/_/g, '/')
  const padding = '='.repeat((4 - (cleaned.length % 4)) % 4)
  const binary = atob(cleaned + padding)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++)
    out[i] = binary.charCodeAt(i)
  return out
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, i) => byte === b[i])

function serializeSubscription(sub: PushSubscription): PushSubscriptionData {
  const json = sub.toJSON()
  const endpoint = json.endpoint ?? sub.endpoint
  const p256dh = json.keys?.p256dh
  const auth = json.keys?.auth
  if (!endpoint || !p256dh || !auth)
    throw new Error('prunelle: @prunellejs/pwa browser PushSubscription is missing endpoint or encryption keys')
  return {
    endpoint,
    keys: { p256dh, auth },
    ...(json.expirationTime !== undefined ? { expirationTime: json.expirationTime } : {}),
  }
}

async function fetchPublicKey(path: string): Promise<string> {
  const res = await fetch(path, { credentials: 'same-origin' })
  if (!res.ok)
    throw new Error(`prunelle: @prunellejs/pwa failed to fetch VAPID public key from ${path} (HTTP ${res.status})`)
  const data = (await res.json()) as { publicKey?: unknown }
  if (typeof data.publicKey !== 'string' || data.publicKey.trim() === '')
    throw new Error(`prunelle: @prunellejs/pwa invalid VAPID public key response from ${path}`)
  return data.publicKey.trim()
}

/** Returns `true` when the current browser supports Service Workers, PushManager, and Notifications. */
export function isPushSupported(): boolean {
  return (
    typeof window !== 'undefined'
    && typeof navigator !== 'undefined'
    && 'serviceWorker' in navigator
    && 'PushManager' in window
    && 'Notification' in window
  )
}

/** Returns the active serialized push subscription, or `null` when unsupported or unsubscribed. */
export async function getPushSubscription(): Promise<PushSubscriptionData | null> {
  if (!isPushSupported())
    return null
  const registration = await navigator.serviceWorker.ready
  const existing = await registration.pushManager.getSubscription()
  return existing !== null ? serializeSubscription(existing) : null
}

/**
 * Subscribes the current browser to Web Push notifications and returns a JSON-serializable `PushSubscriptionData`
 * ready to persist on the server and pass directly to `pwa.push(subscription, payload)`.
 */
export async function subscribePush(options?: SubscribePushOptions): Promise<PushSubscriptionData> {
  if (!isPushSupported())
    throw new Error('prunelle: @prunellejs/pwa Web Push is not supported in this browser')

  if (options?.requestPermission !== false && Notification.permission === 'default') {
    const permission = await Notification.requestPermission()
    if (permission !== 'granted')
      throw new Error(`prunelle: @prunellejs/pwa notification permission was ${permission}`)
  }
  else if (Notification.permission === 'denied') {
    throw new Error('prunelle: @prunellejs/pwa notification permission is denied')
  }

  const registration = await navigator.serviceWorker.ready
  const existing = await registration.pushManager.getSubscription()
  const publicKey = options?.publicKey?.trim() || await fetchPublicKey(options?.publicKeyPath ?? DEFAULT_VAPID_PATH)
  if (existing !== null) {
    // A subscription made under another VAPID key can never receive this server's pushes: drop it and subscribe again.
    const held = existing.options?.applicationServerKey
    if (!held || sameBytes(new Uint8Array(held as ArrayBuffer), urlBase64ToUint8Array(publicKey)))
      return serializeSubscription(existing)
    await existing.unsubscribe()
  }
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: options?.userVisibleOnly ?? true,
    applicationServerKey: urlBase64ToUint8Array(publicKey),
  })
  return serializeSubscription(subscription)
}

/** Unsubscribes the current browser from Web Push notifications. Returns `true` if a subscription was removed. */
export async function unsubscribePush(): Promise<boolean> {
  if (!isPushSupported())
    return false
  const registration = await navigator.serviceWorker.ready
  const existing = await registration.pushManager.getSubscription()
  if (existing === null)
    return false
  return existing.unsubscribe()
}
