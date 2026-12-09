// Browser-only WebAuthn Passkey helper (`@prunellejs/auth/passkey`).
// Zero server imports: pages that do not import this subpath ship 0 bytes of passkey client code.

export interface PasskeyClientOptions {
  /** Auth route prefix (default: `'/auth'`). */
  basePath?: string | undefined
  /** Optional custom fetch implementation. */
  fetch?: typeof globalThis.fetch | undefined
}

export interface RegisterPasskeyOptions extends PasskeyClientOptions {
  /** Optional human-readable label for the passkey (e.g. "MacBook Touch ID"). */
  name?: string | undefined
  /** A current authentication code or an unused recovery code, which an account with two-factor sign-in must send to add a passkey. */
  code?: string | undefined
  /** The account's current password, which proves a session older than ten minutes when `stepUp` is on and the account has no two-factor sign-in. */
  currentPassword?: string | undefined
}

export interface SignInWithPasskeyOptions extends PasskeyClientOptions {
  /** Optional email hint to restrict credentials to a specific account. */
  email?: string | undefined
  /** Optional browser mediation mode (e.g. `'conditional'` for autofill UI). */
  mediation?: CredentialMediationRequirement | undefined
  /** Optional post-login redirect hint. */
  redirect?: string | undefined
}

interface JsonCredentialDescriptor {
  type: 'public-key'
  id: string
  transports?: AuthenticatorTransport[] | undefined
}

function base64UrlToBuffer(value: string): ArrayBuffer {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/')
  const padLen = (4 - (padded.length % 4)) % 4
  const binary = atob(padded + '='.repeat(padLen))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++)
    bytes[i] = binary.charCodeAt(i)
  return bytes.buffer
}

function bufferToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  for (let i = 0; i < bytes.length; i++)
    binary += String.fromCharCode(bytes[i]!)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function postJson<T>(fetchImpl: typeof globalThis.fetch, url: string, body: unknown): Promise<T> {
  const res = await fetchImpl(url, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', 'accept': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = await res.json() as Record<string, unknown>
  if (!res.ok) {
    const msg = typeof data.error === 'string' ? data.error : `Passkey request failed (${res.status})`
    throw new Error(msg)
  }
  return data as T
}

function decodeDescriptor(desc: JsonCredentialDescriptor): PublicKeyCredentialDescriptor {
  return {
    type: 'public-key',
    id: base64UrlToBuffer(desc.id),
    ...(desc.transports ? { transports: desc.transports } : {}),
  }
}

export function isPasskeySupported(): boolean {
  return typeof globalThis.window !== 'undefined'
    && typeof globalThis.PublicKeyCredential !== 'undefined'
    && typeof globalThis.navigator !== 'undefined'
    && typeof globalThis.navigator.credentials?.create === 'function'
    && typeof globalThis.navigator.credentials?.get === 'function'
}

export async function registerPasskey(options: RegisterPasskeyOptions = {}): Promise<{ ok: true, passkey: Record<string, unknown> }> {
  if (!isPasskeySupported())
    throw new Error('Passkeys are not supported in this browser')
  const base = (options.basePath ?? '/auth').replace(/\/$/, '')
  const fetchImpl = options.fetch ?? globalThis.fetch
  const proof = {
    ...(options.code ? { code: options.code } : {}),
    ...(options.currentPassword ? { currentPassword: options.currentPassword } : {}),
  }

  const start = await postJson<{
    ok: true
    options: {
      challenge: string
      rp: PublicKeyCredentialRpEntity
      user: { id: string, name: string, displayName: string }
      pubKeyCredParams: PublicKeyCredentialParameters[]
      timeout?: number
      attestation?: AttestationConveyancePreference
      authenticatorSelection?: AuthenticatorSelectionCriteria
      excludeCredentials?: JsonCredentialDescriptor[]
    }
  }>(fetchImpl, `${base}/passkeys/register/options`, proof)

  const pubKey: PublicKeyCredentialCreationOptions = {
    challenge: base64UrlToBuffer(start.options.challenge),
    rp: start.options.rp,
    user: {
      id: base64UrlToBuffer(start.options.user.id),
      name: start.options.user.name,
      displayName: start.options.user.displayName,
    },
    pubKeyCredParams: start.options.pubKeyCredParams,
    ...(start.options.timeout !== undefined ? { timeout: start.options.timeout } : {}),
    ...(start.options.attestation !== undefined ? { attestation: start.options.attestation } : {}),
    ...(start.options.authenticatorSelection !== undefined ? { authenticatorSelection: start.options.authenticatorSelection } : {}),
    ...(start.options.excludeCredentials ? { excludeCredentials: start.options.excludeCredentials.map(decodeDescriptor) } : {}),
  }

  const cred = await navigator.credentials.create({ publicKey: pubKey }) as PublicKeyCredential | null
  if (!cred)
    throw new Error('Passkey registration was cancelled')
  const response = cred.response as AuthenticatorAttestationResponse
  const transports = typeof response.getTransports === 'function' ? response.getTransports() : undefined

  return postJson(fetchImpl, `${base}/passkeys/register/verify`, {
    id: cred.id,
    rawId: bufferToBase64Url(cred.rawId),
    ...(options.name ? { name: options.name } : {}),
    ...proof,
    response: {
      clientDataJSON: bufferToBase64Url(response.clientDataJSON),
      attestationObject: bufferToBase64Url(response.attestationObject),
      ...(transports ? { transports } : {}),
    },
  })
}

export type PasskeySignInResult =
  | { ok: true, user: Record<string, unknown>, twoFactorRequired?: false | undefined }
  | { ok: true, twoFactorRequired: true, methods: Array<'totp' | 'passkey'>, userId: string, user?: undefined }

async function runAssertion<T = { ok: true, user: Record<string, unknown> }>(
  fetchImpl: typeof globalThis.fetch,
  optionsUrl: string,
  verifyUrl: string,
  startBody: Record<string, unknown>,
  extraVerify: Record<string, unknown>,
  mediation?: CredentialMediationRequirement,
): Promise<T> {
  if (!isPasskeySupported())
    throw new Error('Passkeys are not supported in this browser')

  const start = await postJson<{
    ok: true
    options: {
      challenge: string
      timeout?: number
      rpId?: string
      userVerification?: UserVerificationRequirement
      allowCredentials?: JsonCredentialDescriptor[]
    }
  }>(fetchImpl, optionsUrl, startBody)

  const pubKey: PublicKeyCredentialRequestOptions = {
    challenge: base64UrlToBuffer(start.options.challenge),
    ...(start.options.timeout !== undefined ? { timeout: start.options.timeout } : {}),
    ...(start.options.rpId !== undefined ? { rpId: start.options.rpId } : {}),
    ...(start.options.userVerification !== undefined ? { userVerification: start.options.userVerification } : {}),
    ...(start.options.allowCredentials ? { allowCredentials: start.options.allowCredentials.map(decodeDescriptor) } : {}),
  }

  const cred = await navigator.credentials.get({
    publicKey: pubKey,
    ...(mediation !== undefined ? { mediation } : {}),
  }) as PublicKeyCredential | null
  if (!cred)
    throw new Error('Passkey authentication was cancelled')
  const response = cred.response as AuthenticatorAssertionResponse

  return postJson(fetchImpl, verifyUrl, {
    ...extraVerify,
    id: cred.id,
    rawId: bufferToBase64Url(cred.rawId),
    response: {
      clientDataJSON: bufferToBase64Url(response.clientDataJSON),
      authenticatorData: bufferToBase64Url(response.authenticatorData),
      signature: bufferToBase64Url(response.signature),
      ...(response.userHandle ? { userHandle: bufferToBase64Url(response.userHandle) } : {}),
    },
  })
}

export async function signInWithPasskey(options: SignInWithPasskeyOptions = {}): Promise<PasskeySignInResult> {
  const base = (options.basePath ?? '/auth').replace(/\/$/, '')
  const fetchImpl = options.fetch ?? globalThis.fetch
  return runAssertion<PasskeySignInResult>(
    fetchImpl,
    `${base}/passkeys/login/options`,
    `${base}/passkeys/login/verify`,
    options.email ? { email: options.email } : {},
    options.redirect ? { redirect: options.redirect } : {},
    options.mediation,
  )
}

export async function verifyPasskey2FA(options: PasskeyClientOptions = {}): Promise<{ ok: true, user: Record<string, unknown> }> {
  const base = (options.basePath ?? '/auth').replace(/\/$/, '')
  const fetchImpl = options.fetch ?? globalThis.fetch
  return runAssertion(
    fetchImpl,
    `${base}/passkeys/2fa/options`,
    `${base}/passkeys/2fa/verify`,
    {},
    {},
  )
}
