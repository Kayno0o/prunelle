---
title: "@prunellejs/auth"
description: Zero-dependency Bun-native auth — Argon2id passwords, hashed sessions, magic links, OAuth 2.0 + PKCE, TOTP 2FA, WebAuthn Passkeys, Organizations, and RGPD.
section: plugins
order: 2
---

**Tier: experimental.** It may break in any minor release until it has been hardened, and `prunelle check` says so in each app using it ([tiers](/docs/plugins/ecosystem#tiers)).

`@prunellejs/auth` ships a complete authentication and multi-tenant authorization layer with **zero external dependencies**, built natively on `Bun.password` (Argon2id), Web Crypto, and `bun:sqlite`.

## Setup

```ts
// src/auth.ts
import { createAuth, github } from '@prunellejs/auth'
import { sqliteAuthStore } from '@prunellejs/auth/sqlite'
import { mail } from './mail'

export const auth = createAuth({
  store: sqliteAuthStore('./data/app.sqlite'), // or leave it out to use the SQLite or Postgres `store` from prunelle.config.ts (`postgresAuthStore()` is in `@prunellejs/auth/postgres`)
  secret: process.env.AUTH_SECRET,
  defaultRedirect: '/dashboard',
  mailer: mail, // Pass a @prunellejs/mail Mailer directly, or a custom sendMail(m) function
  totp: { issuer: 'Acme' }, // opt-in (`true` or options; default `false`)
  passkeys: { rpName: 'Acme' }, // opt-in (`true` or options; default `false`)
  orgs: true, // opt-in (default `false`)
  providers: [
    github({
      clientId: process.env.GITHUB_CLIENT_ID!,
      clientSecret: process.env.GITHUB_CLIENT_SECRET!,
    }),
  ],
})
```

- **`secret`**: In `NODE_ENV=production`, `secret` (or `AUTH_SECRET`) is **required** and must be at least **32 UTF-8 bytes**: a production start refuses without it (through `requires()`, so `prunelle check` and `prunelle dev` warn first), while `prunelle build` runs without it, since a build signs nothing. An empty string is rejected in every environment. Outside production, omitting `secret` generates an ephemeral key per process. `secret` also derives the AES-256-GCM key (via HKDF-SHA256) used to encrypt TOTP seeds at rest, and keys the hashes of recovery codes, so a leaked database alone cannot check a guess against them. A seed is stored as `v2.<key id>.<iv>.<ciphertext>`, with the user's id as additional data, so a seed copied from one user's row to another's does not open.
- **Rotating `secret`**: Pass a list, the current secret first: `secret: [process.env.AUTH_SECRET_NEW, process.env.AUTH_SECRET_OLD]`. Or keep `AUTH_SECRET` as the current one and list the retired ones, comma separated, in `AUTH_SECRET_PREVIOUS`. Each secret must meet the same 32-byte floor in production. The key id in a seed's prefix names the secret that made it, so every user with TOTP signs in through the rotation: a seed made under a retired secret (or by 0.11, which stored no key id) is written again under the current one the first time its owner uses it, and the pending 2FA, OAuth and passkey cookies signed under a retired one stay valid for their few minutes. Recovery codes are keyed with the secret they were made under and keep checking against every listed one, so drop a retired secret only once its users have signed in, and regenerate a recovery code set that must outlive it. A seed made under a secret no longer listed makes `/totp/verify` answer `500` with a message naming the missing key.
- **`site`**: Inherited from top-level `site` in `prunelle.config.ts` (or passed directly). Mailed verification/magic/invite links, OAuth callbacks, and WebAuthn `origin`/`rpId` defaults are built from it — never from the client-controlled `Host` header. Without it, mailed links and passkeys work only on loopback hosts (`localhost` / `127.0.0.1`), and other hosts receive `500` (passkeys also take `passkeys.origin`).
- **`cookieName` / `acceptLegacyCookie`**: Session cookie name (default `'pru_session'`). Over https the session cookie is sent as `__Host-pru_session` (Secure, `Path=/`, no `Domain`), so a sibling subdomain cannot set or shadow it; over http it keeps the plain name. By default (`acceptLegacyCookie: false`), unprefixed session cookies are ignored over https so sibling subdomains cannot fixate sessions; set `acceptLegacyCookie: true` temporarily while upgrading an existing app to read and promote sessions still under the plain name on their next request. A name that already starts with `__` is used as given (and `__Host-` / `__Secure-` names always set `Secure`, including on sign-out). Short-lived signed cookies use `${cookieName}_oauth`, `${cookieName}_2fa`, and `${cookieName}_webauthn` — also `__Host-`-prefixed over https, each signed for its own purpose, and declared in `<CookieTable>` only when their feature is enabled.
- **`sessionTtlSeconds` / `absoluteTtlSeconds`**: A session lasts `sessionTtlSeconds` (default 30 days) from its last renewal, and never longer than `absoluteTtlSeconds` (default 90 days) from sign-in, however often it is used: a session past that is refused and deleted, and the visitor signs in again. Set `absoluteTtlSeconds: false` to let renewal go on forever.
- **`minPasswordLength` / `maxPasswordLength`**: `minPasswordLength` defaults to `12` (aligned with CNIL recommendations), and `maxPasswordLength` defaults to `1024` (characters / UTF-8 bytes), enforced before Argon2id hashing. Passwords hash with Argon2id at 19 MiB and 2 passes, and a right password stored as Argon2id with less memory or fewer passes, and not more of the other, is hashed again when its owner signs in, so raising the cost reaches accounts over time. Hashes of another algorithm (bcrypt, Argon2i, Argon2d) are left as they are, as an app may share the column with another system. The new hash is written only while the stored one is still the one that was verified, so a reset or password change landing meanwhile is never overwritten and the sign-in is refused; a custom store implements `updatePasswordHashIf` for that to hold across instances. Mailed links carry a tag of the password hash, so this once-per-account rehash ends the account's outstanding reset, verification and magic links, like a password change does: the user asks for a new one. Cheap parameters are used only when `NODE_ENV=test` and the entry file is a `*.test.*` or `*.spec.*` file, that is a run under `bun test`: a deployed server started with `NODE_ENV=test` by mistake still hashes at full cost.
- **`requireEmailVerification`**: Defaults to `true`. `POST /auth/signup` creates an unverified account, sends a one-time verification link (`kind: 'verify-email'`, bound against pre-hijacking), and returns `202 { ok: true, verificationRequired: true }` without opening a session. The mail is sent after the answer, on a new, an unverified and an already verified address alike, so the response time does not say whether an account exists; a send that fails is logged, takes its link back and undoes the sign-up (the account of a new address is deleted), and the visitor signs up again. A second sign-up on the same unverified address clears its password and name and mails a fresh link, so no password typed before the mailbox is proven takes effect: the owner is signed in by the link and sets a password afterwards. `POST /auth/signin` refuses unverified accounts with `403`, and unverified OAuth callbacks do not open a session (or persist an unverified provider link) until the email is verified. Set `requireEmailVerification: false` only when intentionally allowing unverified password sessions. With no `mailer` or `sendMail`, a production start refuses, since no account could ever be verified.
- **`unverifiedTtlSeconds`**: Defaults to 7 days. Each prune deletes an account whose address is still unverified that long after sign-up, with its tokens, so a sign-up abandoned before its link is clicked does not keep an email and a password hash forever (RGPD art. 5.1.e). Set `false` to keep them; ignored when `requireEmailVerification` is `false`.
- **`inactivity`**: Off by default, and `prunelle check` warns `[auth/no-inactivity]` until it is set. `inactivity: true` deletes an account nobody signed in to for 2 years, which the CNIL deems proportionate, after mailing its owner 30 days before (`kind: 'inactive-account'`, its `url` the `defaultRedirect` page on the `site`); `{ days, warnDays }` sets both periods. A sign-in or a session renewal keeps the account and clears the warning; an admin acting as the account does not. The deletion goes through `auth.deleteUser()`, so `onDeleteUser` and the app's rows go with it, and an account it refuses (the last owner of a shared organization, a throw from `onDeleteUser`) stays and is logged. The purge runs daily at 4:00 on [`@prunellejs/jobs`](/docs/plugins/jobs) when the app has it, otherwise in each process a minute after it starts and every 24 hours; under `prunelle start --workers` every process runs it, and the store hands each account to one of them, so an owner gets one mail and one deletion. It needs a `mailer` and the `site`, or a production start refuses: an account is never deleted unwarned, and a warning that cannot be sent is tried again the next day. `inactivity: false` keeps accounts until their owner deletes them, and silences the warning.
- **`storeOAuthProfile`**: Defaults to `false`. An OAuth sign-up creates the account from the provider's email alone; with `true` it also keeps the provider's display name and avatar URL (RGPD art. 5.1.c, data minimisation: an avatar URL is a third-party address the account's pages would load). Accounts created before the change keep what they hold.
- **`onSignUp` / `onOAuthSignIn`**: `onSignUp({ user, provider, profile })` runs before an account is stored, however it is created: a password or magic-link sign-up, an OAuth sign-up (with `provider` and `profile` set), or `auth.createUser`. `onOAuthSignIn({ user, provider, profile })` runs on every OAuth sign-in, the first included. The fields either returns are written to the account, so a role can be granted to a known provider id, or an avatar refreshed at each sign-in without touching a name the user typed. A throw refuses the attempt: the form goes back with `signup.refused` or `signin.refused`, a JSON caller gets `403`, and `auth.createUser` rejects with an `AuthRefusal`. `profile` also carries `bannerUrl` and `accentColor` (`#rrggbb`) when the provider has them (Discord does), and `profile.raw` the provider's own profile JSON, for what these leave out.
- **Usernames**: An account may hold a `username`, unique whatever its case: `Alice` and `alice` are one name, stored as typed, NFKC-normalised, trimmed and with inner whitespace folded to one space. A username is 2 to 32 letters or digits in any script, with spaces, dots, hyphens or underscores between them, and never mixes Latin with Cyrillic or Greek, so `аlice` with a Cyrillic `а` cannot pass for `alice`. `usernameProblem(name)` tells an island why one is refused, before the form is posted. Set `requireUsername: true` to refuse a sign-up form without one; an OAuth or magic-link sign-up gets one only from `onSignUp`.
- **`trustProxy`**: Inherited from `prunelle.config.ts` (`false` by default). Behind a TLS proxy, set `site` to the public https origin or `trustProxy` to the proxy: with neither, a request that reaches the server over plain HTTP gets its session cookie without `Secure` and the `__Host-` prefix, and the first such request that carries `x-forwarded-proto: https` logs a warning naming both keys. Rate limiting keys on `ctx.ip` across sign-up, sign-in, magic-link, verification, password-reset, and OAuth endpoints. Mails to one address are counted per purpose, at most 3 per 10 minutes each (`rateLimit.mailsPerAddress`): a verification link (sign-up or an unverified OAuth sign-up), a magic link, a password reset and an org invite each have their own budget, so someone asking for magic links to your address does not use up your password reset. A reset is counted per client address, so someone asking for resets from their own address never uses up yours, and an email's resets across addresses stop at twice that; all the other purposes share a total of twice a purpose's budget, apart from the resets. An email therefore receives at most 12 mails per 10 minutes by default, 6 resets and 6 of the others, and a magic link or a verification asked for by anyone never delays your reset. Someone holding many addresses can still fill the reset total of 6 and delay the owner's reset by up to 10 minutes. Wrong passwords are counted twice. One address is refused on an account after 10 wrong passwords in an hour, so someone guessing locks out only their own address and the owner, from another, keeps signing in. Across all addresses, past 100 wrong passwords in an hour (`rateLimit.failuresPerAccount`), each address gets one attempt per 30 seconds on that account and the addresses together at most 10 per 30 seconds, so a guess spread over many addresses stays slow and an attacker polling from a few addresses never takes the owner's slot. An attacker holding 10 or more addresses can still use up the account's slots and keep password sign-in closed until a reset, a magic link or a provider sign-in. Behind a proxy that reaches the server without `trustProxy` (a request carrying `x-forwarded-for`, `x-forwarded-proto`, `x-real-ip` or `forwarded` while `trustProxy` is off), `ctx.ip` is the proxy and the same for everyone, so no address is told apart: the 10-per-address lock is not applied and, past 100, the whole account shares one attempt per 30 seconds, which someone sending wrong passwords can keep taking before the owner (a magic link, a provider or a passkey still signs the owner in). Set `trustProxy` to get the per-address behaviour. A completed password reset starts both counts from zero, a magic link or a provider sign-in never depends on them, and a right password never counts. The second-factor step does the same with wrong TOTP codes, recovery codes and passkey assertions: past 10 in an hour on one account (`rateLimit.twoFactorFailuresPerAccount`), `/totp/verify`, `/totp/disable`, and `/passkeys/2fa/verify` answer `429` (dropping the pending sign-in cookie on verify, so the next try starts from the password again). A login that names no account is counted under one of 1024 shared keys picked by an HMAC under the auth secret, so no one can aim made-up addresses at the key of an address to tell it from a real account, and thousands of made-up addresses cannot push a real account's count out of the limiter, which keeps 10 000 keys; a made-up address still locks after the same 10 wrong passwords, so the answers do not tell it from a real one. The counts live in each process's memory unless the app sets a `store`: with `--workers` and no `store`, `prunelle start` lists the rate limits among what each process keeps alone, and a client gets each limit once per process. Mails are still counted per address, known or not, as a sign-up's verification link goes to an address with no account yet.
- **`stepUp`**: Off by default: a sensitive change (exporting or deleting the account, adding or removing a TOTP or a passkey, regenerating recovery codes) needs a sign-in from the last 10 minutes (`FRESH_SIGNIN_MS`), else `403` `reauth-required`. With `stepUp: true`, an older session may instead send the current password as `currentPassword`, or, when the account has TOTP, a current code or an unused recovery code as `code`, with the change itself, so a long session never has to sign out and in again. The refusal then lists what it accepts in `methods`. A wrong password counts in the account's wrong-password limits, a wrong code in the second-factor limit, and both answer `401` (`429` past the limit). A fresh sign-in still needs nothing sent. Recovery codes and passkey registration keep asking for a code whatever else proves the session, when the account has TOTP. `GET /auth/me/export` has a `POST` twin to carry the proof in a body, as a link's query string must not.
- **SQLite tables**: `sqliteAuthStore()` runs in WAL mode with `secure_delete` on, so a deleted account, session or token is overwritten in the file rather than left in a free page, and a file it creates (with its `-wal` and `-shm`) is readable by the server's user alone (`0600`). A file that already exists keeps its mode: tighten it with `chmod 600`. Given a file path, it opens the file (creating its folder) at first use, so `prunelle build` importing your config creates no database. A relative path is read from the app's folder, wherever the server was started from. It lazily migrates TOTP, recovery code, passkey, and organization tables on first use — existing databases upgrade cleanly without manual SQL migrations.

The object `createAuth()` returns is both your handle and the plugin. Register it in `prunelle.config.ts`:

```ts
import { defineConfig } from 'prunelle/config'
import { auth } from './src/auth'

export default defineConfig({
  site: 'https://example.com',
  plugins: [auth],
})
```

## Built-in endpoints

| Route | Behavior |
| :--- | :--- |
| `POST /auth/signup` | Argon2id password hash; sends a verification email after the response and returns `202` without opening a session (`201` + session only when `requireEmailVerification: false`). An optional `username` field (required with `requireUsername: true`) is refused as `signup.invalid-username` or `signup.username-taken`. |
| `GET` / `POST /auth/verify-email` | `GET` shows a one-button confirmation page and leaves the token unused so mail scanners cannot burn it; `POST` marks `emailVerified = true` and opens a session cookie. |
| `POST /auth/signin` | Takes the email or the username in `login` (or `email`). Timing-safe Argon2id verify, refuses unverified accounts (`403`) when verification is required, per-IP rate limiting and a per-address and a per-account ceiling on wrong passwords (`429`). When 2FA is enabled, issues a 5-minute signed `${cookieName}_2fa` cookie instead of opening a session. |
| `POST /auth/signout` | Revokes hashed session and clears cookie. |
| `GET /auth/session` | Returns the current public user JSON. |
| `GET` / `POST /auth/me/export` | Downloads `auth.exportUser()` for the signed-in user as `account.json`. Needs a sign-in from the last 10 minutes (`FRESH_SIGNIN_MS`), otherwise `403` with `code: 'reauth-required'`, unless `stepUp` lets the `POST` carry a password or code. |
| `POST /auth/me/delete` | Deletes the signed-in account through `auth.deleteUser()` and signs out, with the same 10-minute rule. Refuses `409` while the user is the last owner of an organization with other members; organizations they alone belong to go with the account. |
| `POST /auth/magic-link` & `GET` / `POST /auth/magic-link/verify` | One-time email login via `@prunellejs/mail` using the same scanner-safe two-step `GET` → `POST` flow. A link is tied to the browser that asked for it, through a short-lived `${cookieName}_link` cookie (declared in `<CookieTable>` when the app mails): opened elsewhere, for instance on the owner's phone, the page names the address it signs in and posts `confirm=other-browser` once the visitor continues, and until then the token stays unused, so a link an attacker asked for and sent to someone else does not sign them in as the attacker without showing whose account it is. A JSON `POST` without `confirm` gets `409` `{ code: 'link.other-browser', email }`. A verification link (also the one mailed after an OAuth sign-up) and a password reset link work the same, the reset link showing its password form only after the visitor continues; a link made by `auth.sendMagicLink()` (no browser to bind to) or by 0.11 works anywhere. The first link sign-in verifies the address and clears any prior unverified password, sessions, provider links, TOTP, recovery codes and passkeys (so does a verification link, a provider sign-in, a password reset or a second sign-up on that address). |
| `POST /auth/forgot-password` & `GET` / `POST /auth/reset-password` | One-time password reset via `mailer`/`sendMail` (`kind: 'reset-password'`, uniform `200`/`303` response without revealing account existence). `GET` renders a zero-JS reset form; `POST` validates password length before consuming the token, updates the hash, revokes all sessions, and enforces 2FA when active. |
| `POST /auth/change-password` | Authenticated password change: verifies `currentPassword`, validates `newPassword`, updates the hash, revokes all other sessions, and rotates the current session cookie. |
| `GET /auth/oauth/:provider` & callback | OAuth 2.0 + PKCE (`S256`) with HMAC-signed state (`github`, `discord`, `google`, or custom `oauthProvider`), rate limited. Cancelled provider logins redirect browsers with `?error=signin.oauth-cancelled`. |
| `POST /auth/totp/{setup,confirm,disable,recovery-codes}` & `GET`/`POST /auth/totp/verify` | Opt-in (`totp: true` or `{ issuer?, verifyPath? }`). Zero-JS HTML form and JSON flows for TOTP 2FA enrollment, 10 single-use recovery codes, verification, and disablement. |
| `POST /auth/passkeys/{register,login,2fa}/{options,verify}`, `GET /auth/passkeys`, `POST /auth/passkeys/delete` | Opt-in (`passkeys: true` or `{ rpId?, rpName?, origin?, userVerification? }`). WebAuthn L2 passkey registration, passwordless sign-in, 2FA verification, listing, and deletion. |
| `POST /auth/orgs`, `/auth/orgs/invite`, `GET`/`POST /auth/orgs/invite/accept`, `/auth/orgs/member/{role,remove}` | Opt-in (`orgs: true`). Organization creation, email invitations, membership role management, and self-leave / removal. |

## Form errors without JavaScript

A sign-up, sign-in or two-factor form that fails goes back to the page it was posted from, with a code in the URL: `/login?error=signin.invalid-credentials`. An export link or a delete form refused for a stale sign-in or a last owner does the same, with `account.reauth-required` or `account.last-owner`; the `app` template shows both on its dashboard. A sign-up awaiting email verification goes back with `?notice=signup.verification-sent`, rather than to its `redirect`, which a guard would bounce an unverified visitor from. The page reads the code with `auth.formMessage(url)`, which returns the form, the field when the message is about one, a tone and the text, and nothing for a code the plugin does not send:

```tsx
import type { PageProps } from 'prunelle'
import { Field, Notice } from '@prunellejs/ui'
import { auth } from '../auth'

export default function Login({ url }: PageProps) {
  const message = auth.formMessage(url)
  return (
    <form action="/auth/signin" method="post">
      {message?.form === 'signin' && message.field === undefined && <Notice tone={message.tone} role="alert">{message.text}</Notice>}
      <Field id="email" label="Email" error={message?.field === 'email' ? message.text : undefined}><input id="email" name="email" type="email" /></Field>
    </form>
  )
}
```

The page is found from the request's `Referer`, and only when it has the request's origin. A page whose `Referrer-Policy` sends none, and every JSON caller, gets `{ ok: false, error, code }` instead. The `app` template's `/login` shows every code beside its field.

## TOTP 2FA & recovery codes

TOTP routes are opt-in: enable them with `totp: true` or `totp: { issuer?, verifyPath? }` (and optional `twoFactorRedirect`, defaulting to `${basePath}/totp/verify`). TOTP works end-to-end with plain HTML forms (**0 B of JavaScript**) or JSON API calls:

- **Sign-in challenge**: When a user with TOTP enabled signs in via any path — password (`POST /auth/signin`), magic link (`POST /auth/magic-link/verify`), OAuth callback (`GET /auth/oauth/:provider/callback`), or passkey login (`POST /auth/passkeys/login/verify`) — no session is opened yet. Prunelle sets a 5-minute HttpOnly signed `${cookieName}_2fa` cookie; HTML/browser requests redirect to `/auth/totp/verify?next=...` and JSON requests receive `{ ok: true, twoFactorRequired: true, methods: ['totp', ...], userId }` (passkey login requires TOTP or a recovery code and does not allow reusing a passkey as the second factor).
- **Enrollment & recovery codes**:
  - `POST /auth/totp/setup` (authenticated) generates a pending enrollment `{ secret, otpauthUrl }` encrypted at rest with AES-256-GCM.
  - `POST /auth/totp/confirm` (authenticated, `code`) verifies the first 6-digit code, activates TOTP, and returns 10 single-use recovery codes (`XXXX-XXXX`).
  - `GET /auth/totp/verify` renders a zero-JS verification form; `POST /auth/totp/verify` accepts either a 6-digit TOTP code or a recovery code, clears the pending 2FA cookie, and opens the session.
  - `POST /auth/totp/disable` (authenticated, `code`) requires a valid TOTP or recovery code, disables TOTP, and removes stored recovery codes.
  - `POST /auth/totp/recovery-codes` (authenticated, TOTP enabled) returns 10 new recovery codes; the earlier ones stop working. It needs a current authentication code or an unused recovery code in `code`, like `/totp/disable`, and wrong ones count against the second-factor limit.
  - These routes, and passkey registration and deletion, need a sign-in from the last 10 minutes (`FRESH_SIGNIN_MS`), as exporting or deleting the account does (or, with [`stepUp`](#configuration), the current password or a code sent with the request): a stale session gets `403` `{ code: 'reauth-required' }`, or a form goes back to its page with `?error=account.reauth-required`. Adding or removing a TOTP or a passkey signs out every other session of the user, in case one is an attacker's, and the current one carries on under a new cookie.
- **Programmatic API**: `auth.setupTotp(userId, opts?)`, `auth.confirmTotp(userId, code)`, `auth.verifyTotp(userId, code)`, `auth.disableTotp(userId, code)`, and `auth.regenerateRecoveryCodes(userId)` (plus pure helpers `generateTotpSecret`, `generateTotpCode`, and `buildOtpauthUrl`).

## Passkeys / WebAuthn

`@prunellejs/auth` implements WebAuthn Level 2 (`ES256`, `RS256`, and `EdDSA`) directly on Web Crypto with zero external dependencies, supporting both **passwordless sign-in** (discoverable credentials or optional `email` hint, answered the same way for an unknown email, listing at least 4 credentials, decoy ids filling up what the account lacks) and **passkey 2FA** (when a signed-in user with a pending 2FA cookie has registered passkeys). Registration refuses a malformed key with a `400`: an EC point off the curve, an RSA key under 2048 bits, a CBOR map with a repeated key, or bytes after the attestation or the authenticator data.

Passkey routes are opt-in: enable them with `passkeys: true` or `passkeys: { rpId?, rpName?, origin?, userVerification? }`. By default, `userVerification` is `'required'` for registration and passwordless login (so a stolen security key tapped without a PIN or biometric cannot sign in alone) and `'preferred'` when the passkey is used as a second factor; pass `userVerification: 'preferred'` or `'discouraged'` to opt out explicitly. In browser islands, import from the dedicated browser-only subpath `@prunellejs/auth/passkey` — pages that do not import it ship **0 B** of passkey client code:

```tsx
// Browser island (ships passkey client code ONLY where imported)
import { isPasskeySupported, registerPasskey, signInWithPasskey, verifyPasskey2FA } from '@prunellejs/auth/passkey'

export function PasskeyLogin() {
  async function login() {
    if (!isPasskeySupported()) return
    const res = await signInWithPasskey()
    if (res.twoFactorRequired) window.location.assign('/auth/totp/verify?next=%2Fdashboard')
    else if (res.ok) window.location.assign('/dashboard')
  }
  return <button type="button" onClick={login}>Sign in with a passkey</button>
}
```

Use `registerPasskey({ name, code, currentPassword })` for authenticated enrollment (an account with TOTP must pass a current authentication or recovery code as `code`, checked before the registration is saved; with `stepUp` on, a session older than ten minutes also needs `currentPassword`, or the `code` for an account with TOTP, and the helper sends both with each of its two requests), `verifyPasskey2FA()` to satisfy a pending 2FA challenge with a passkey, and `auth.listPasskeys(userId)` / `auth.deletePasskey(userId, credentialId)` on the server.

## Organizations & org-scoped guards

Organization routes and `org`/`orgMembership` locals are opt-in: pass `orgs: true` to `createAuth()`. Built-in multi-tenant organizations support roles (`'owner'`, `'admin'`, `'member'`, or custom strings up to 64 characters), email invitations (`kind: 'org-invite'`, expiring after `orgInviteTtlSeconds`, default 7 days), and scanner-safe no-JS acceptance (`GET /auth/orgs/invite/accept?token=...` renders a confirmation page; `POST` checks that the signed-in user's email matches the invitation and is verified when `requireEmailVerification` is on). Removing or demoting the last `'owner'` of an organization is always refused.

Protect any organization route folder with `auth.guard({ org, role })`:

```ts
// src/routes/org/[org]/settings/_middleware.ts
import { auth } from '../../../../auth'

export default auth.guard({
  redirectTo: '/login',
  org: true,
  role: ['owner', 'admin'],
})
```

- **`org` option**:
  - `org: true` resolves the organization from `ctx.params.org ?? ctx.params.orgId ?? ctx.params.slug`.
  - `org: 'teamSlug'` (a string) reads `ctx.params['teamSlug']`; a route without that param answers `403`. A fixed organization goes through a function: `org: () => 'acme'`.
  - `org: async (ctx) => ...` resolves the organization dynamically from the request context.
- **Role checks & `ctx.locals`**: When `org` is set, `role` checks the user's membership role inside that organization (returning `403` on mismatch or non-membership). The built-in roles rank `owner` over `admin` over `member`, so `role: 'admin'` lets an owner through and `role: 'member'` any member; a custom role matches only itself. Without `org`, `role` compares `user.role` exactly. and populates `ctx.locals.org` (`Organization | undefined`) and `ctx.locals.orgMembership` (`OrgMembership | undefined`).
- **Programmatic API**: `auth.createOrg(ownerUserId, { name, slug? })`, `auth.getOrg(idOrSlug)`, `auth.listUserOrgs(userId)`, `auth.listOrgMembers(orgId)`, `auth.addOrgMember(orgId, userId, role?)`, `auth.updateOrgMemberRole(orgId, userId, role)`, `auth.removeOrgMember(orgId, userId)`, `auth.inviteToOrg(orgId, { email, role?, invitedBy, origin?, redirectTo? })`, `auth.acceptOrgInvite(token, userId)`, `auth.revokeOrgInvite(orgId, inviteId)`, and `auth.deleteOrg(orgId)`.

## Protecting routes & actions

Protect any directory with `_middleware.ts`:

```ts
// src/routes/dashboard/_middleware.ts
import { auth } from '../../auth'

export default auth.guard({
  redirectTo: '/login',
  // Optional role check, org scope, or custom predicate (returns 403 on failure):
  // role: 'admin',
  // allow: (user, ctx) => user.emailVerified,
})
```

An account holds several roles in `user.roles`, `['user']` by default (`defaultRoles`). Declare once which role includes which, and both `guard({ role })` and `auth.hasRole(user, role)` follow it downward, never upward:

```ts
export const auth = createAuth({
  roles: { super_admin: ['admin'], admin: ['user'] },
})

auth.hasRole({ roles: ['super_admin'] }, 'admin') // true
auth.hasRole({ roles: ['admin'] }, 'super_admin') // false
```

A role the hierarchy does not name grants only itself, and a hierarchy that loops is refused when `createAuth` runs. A database an older version made keeps working: the SQLite and Postgres stores fill the new `roles` column from the single `role` it held.

Inside any route, layout, or server `action()`, `ctx.locals.user` (`PublicUser | undefined`) and `ctx.locals.session` (`AuthSession | undefined`) are populated lazily on first read. Because session middleware runs with `scope: 'rendered'`, prerendered pages stay on Bun's fast route table.

## Activity log, security notices, bans and acting as

**Activity log.** Auth keeps a log per account of what the account's owner would want to check: each sign-in (whatever the method), a password change or reset, a TOTP, a passkey or a provider added or removed, an email change, new recovery codes, and what an admin did to the account. Each event has a time, the client address (cut as `storeIp` says) and the `User-Agent` (unless `storeUserAgent` is `false`), and the admin behind an admin action. The account reads its own at `GET /auth/me/activity` (`{ ok, events }`, newest first, `?limit=` up to 500 and `?before=` a time in milliseconds to page back), an admin reads any account's at `GET /auth/admin/users/:id/activity`, `auth.listEvents(userId)` does the same from code, and `GET /auth/me/export` carries it as `events`. An event is kept 180 days by default: `activityLog: { retentionDays: 90 }` changes that, and each prune (`pruneExpired`) deletes the older ones. Deleting the account deletes its log with it, and `prunelle rgpd --draft` names the log and its retention in the record of processing. `activityLog: false` keeps none. A custom `AuthStore` implements `recordEvent` and `listEvents`.

An admin is whatever the plugin already calls one: an account holding the `admin` role, or a role the `roles` hierarchy says includes it (`roles: { super_admin: ['admin'] }`).

**Security notices.** The account's owner is mailed, through the `mailer` or `sendMail` that already sends the links, when a sign-in comes from a device the account has not signed in from before (`kind: 'new-signin'`; the first sign-in of an account, and a device whose `User-Agent` the log already holds, send nothing), when the password is changed or reset (`'password-changed'`), when a TOTP, a passkey or a linked provider is added (`'factor-added'`) or removed (`'factor-removed'`), and when the email address changes (`'email-changed'`, sent to the old address, which no longer reaches the account). The mail has a plain default text and carries `event` (the time, address and device) for an app that renders its own. The device is the `User-Agent` the client sent, cut at 200 characters and stripped of control characters, in the mail and in the log. Each kind is on by default and the app turns them off: `securityNotices: false` for all, `securityNotices: { 'new-signin': false }` for one. A notice goes out after the answer, a failed send is logged and never fails the sign-in, and without a log (`activityLog: false`, or a store with no `recordEvent`) no sign-in is told from a new device.

**Banning an account.** `auth.banUser(userId, { reason, until?, by? })` bans it: its sessions end at once and no sign-in opens another, by any method (password, magic link, OAuth, passkey, a second factor), until `until` or until `auth.unbanUser(userId)` lifts it. A banned sign-in answers `403` with `code: 'signin.banned'` (a form goes back with `?error=signin.banned`, which `auth.formMessage(url)` reads), and `auth.createSessionForUser` throws `AuthBanned`. The reason is recorded in the account's log as `account.banned`, with the admin as `actorId`. An admin bans and unbans over HTTP with `POST /auth/admin/users/:id/ban` (`reason`, and `until` as a date or milliseconds; leaving it out or sending `null` keeps the ban until it is lifted) and `POST /auth/admin/users/:id/unban`; an admin cannot ban their own account. `auth.getBan(userId)` reads the ban holding now. A custom `AuthStore` implements `getBan`, `setBan` and `clearBan`.

**Acting as an account.** `auth.actAs(ctx, userId)` lets a signed-in admin act as another account that is not an admin themselves, to see what it sees: the cookie now carries a session of that account, `ctx.locals.session.impersonatorId` holds the admin's id, its `createdAt` is the admin's own sign-in time (so a list of the account's sessions shows it by `impersonatorId`, not by when it started), and the session ends within an hour and is never renewed. `auth.stopActing(ctx)` ends it and signs the admin back in, without a new sign-in: the new session keeps the time the admin really signed in, so stopping does not make it fresh for `stepUp`. The same over HTTP: `POST /auth/admin/users/:id/act-as` and `POST /auth/admin/stop-acting`. While acting, every sensitive change is refused with `403` and `code: 'acting-as'`: exporting or deleting the account, changing the password, adding or removing a TOTP or a passkey (all through the one check `stepUp` already runs), and every organization change (creating one, inviting, accepting an invitation, changing a role, removing a member or leaving), and so are the admin routes. The session also stops resolving once the admin who opened it is banned, deleted or no longer holds the admin role. Starting and stopping are logged on both accounts (`act-as.started`, `act-as.stopped`), so the account's owner sees an admin acted as them.

## Changing the email address

`POST /auth/change-email` (`email`) lets a signed-in account change its address. It mails a link to the new address and changes nothing until its owner opens it: the link shows a button (`GET /auth/change-email/confirm`) and `POST /auth/change-email/confirm` completes it. The link is single use, lives `tokenTtlSeconds` (15 minutes by default), and a newer one replaces the older. Like the sign-in links it is tied to the browser that asked for it: opened in another browser it names the address and waits for `confirm=other-browser`. The request goes through the same check as the other sensitive changes (a sign-in from the last 10 minutes, or `stepUp`'s password or code, and never while an admin acts as the account).

An address another account holds gets the same answer as a free one and no mail, so the form never tells a signed-in user whether an address has an account; a link whose address was taken meanwhile is refused as invalid. Once confirmed, the new address is verified, the old one is mailed the `'email-changed'` notice, the change is logged as `email.changed`, every other session of the account ends and the confirming one carries on, and the account's pending magic, verification and reset links are dropped. It needs `mailer` or `sendMail` and the `site` address, and a form goes back with `?notice=account.email-change-sent` (`account.email-unchanged` for the same address, `account.email-changed` after the link).

## Linking and unlinking a provider

A signed-in account links a provider through the same OAuth flow as a sign-in, started at `GET /auth/oauth/:provider/link` (or `POST`, carrying the proof a stale session needs). The state and PKCE cookie is the sign-in's, signed with the account's id, and the callback links the provider only while that account is still the one signed in. Linking goes through the same check as the other sign-in changes (a sign-in from the last 10 minutes, or `stepUp`'s password or code), because a stolen session that could add a provider of its own would keep its access after the owner signed everything out. The callback sends the browser back to `redirect` with `?notice=account.oauth-linked`, or `?error=account.oauth-already-linked` when another account holds that provider account, `account.oauth-provider-linked` when this account already has another account of that provider, and `account.reauth-required` when the session changed meanwhile.

`GET /auth/me/providers` lists the account's links (`{ ok, providers: [{ provider, createdAt }] }`), and `POST /auth/oauth/:provider/unlink`, proven by the same check, removes one. It is refused with `409` and `account.last-signin-method` when it would leave the account with no password, no passkey, no other provider and no verified email (with a mailer set, the email signs in by magic link, so it counts as a way in). An account made through a provider sets its first password with `POST /auth/set-password` (`password`), proven the same way, and refused with `409` and `password.exists` once it has one. Linking, unlinking and setting a password end the account's other sessions, as adding a TOTP or a passkey does. Linking and unlinking are logged as `oauth.linked` and `oauth.unlinked` (the provider in `detail`) and mail the owner the `factor-added` and `factor-removed` notices, whose text now names a linked provider too. A first sign-in with a provider that links itself to an existing account by its verified email is logged and mailed the same way. A custom `AuthStore` implements `listOAuthAccounts(userId)` and `deleteOAuthAccount(userId, provider)` for the list and the unlink; without them linking still works and unlinking answers `501`.

## Data retention & RGPD helpers

`createAuth()` starts an unref'd background timer (`pruneIntervalMs`, default 15 minutes; set `false` to disable) that calls `store.pruneExpired()` (expired sessions, tokens, passkey challenges and invitations, and unverified accounts past `unverifiedTtlSeconds`) and clears the in-memory renewal cache. A passkey challenge is a single-use token of the store, so with a shared store such as SQLite it is accepted by any instance and survives a restart, and only once. Rate-limit counters live in the server's rate-limit store (memory, or the app's [`store`](/docs/production/deploy-and-compile#several-processes-one-store)) and are swept by it, not by this timer. Call `auth.dispose()` in tests or shutdown hooks to stop it.

For session data minimization, configure:

- `storeIp`: `'truncate'` (default — IPv4 `/24`, IPv6 `/48`), `true` (full IP), or `false` (omit IP).
- `storeUserAgent`: `true` (default) or `false` (omit `User-Agent`).

The `Auth` instance exposes RGPD lifecycle methods delegating to your `AuthStore`:

```ts
const sessions = await auth.listSessions(userId)   // Active non-expired sessions
const dump = await auth.exportUser(userId)          // Profile (no passwordHash), sessions, OAuth, TOTP status (no secret), passkey metadata, orgs & invites, pending links, onExportUser data
const zip = await auth.exportUserZip(userId)        // Portable RGPD art. 20 ZIP archive (README.txt, account.json, per-section JSON, data/*.json)
await auth.deleteUser(userId)                       // Cascades user, sessions, OAuth, tokens, TOTP, recovery codes, passkeys, org memberships & invites
await auth.pruneExpired()                           // Manual purge of expired sessions and tokens, and of accounts left unverified past unverifiedTtlSeconds
await auth.purgeInactive()                          // The inactivity run, now: { warned, deleted }
```

`exportUser(userId)` returns `user`, `sessions`, `oauthAccounts`, `events` (the activity log), `totp` (enabled status and remaining recovery code count — never the TOTP secret or code hashes), `passkeys` (credential summaries without raw public-key material), `organizations`, pending `invitations` to the user's own email, `sentInvitations` (the ones they sent, without the invitee's email, which is the invitee's data), `pendingTokens` (the kind and expiry of each unexpired mailed link, never the token), `app`, whatever `onExportUser(user)` returns, and `data`, the user's rows of the tables [`@prunellejs/db`](/docs/plugins/db) ties to them. `GET`/`POST /auth/me/export` returns `account.json` by default, or downloads a portable `account.zip` archive (built via Bun 1.5's `Bun.Archive`) when called with `?format=zip` or `Accept: application/zip`. For custom export endpoints, `exportUserDataZip(dump, options?)` and `userDataZipResponse(dump, options?)` are also exported from `prunelle/server`. `deleteUser(userId)` cascades across every table; `onDeleteUser(user)` and those rows' deletion run first to erase the app's own data, such as `files.deleteWhere(\`users/\${user.id}\`)` from [`@prunellejs/files`](/docs/plugins/files), and a throw from it keeps the account.

## Custom `AuthStore`

If you implement a custom `AuthStore` (or `AuthStoreExt` for TOTP, passkeys, and organizations) instead of `sqliteAuthStore()` or `memoryAuthStore()`, methods may be synchronous or return a `Promise` (plain Promise-returning wrappers work without needing `async` keywords). Implement all lifecycle methods on the `AuthStore` interface:

- **`deleteUserTokens?(userId: string, kind, expiresBefore?: number)`**: Optional. Deletes the tokens of `kind` issued for `userId` that expire before `expiresBefore` (all of them without it); prunelle calls it once a reset, verification or magic link is mailed, so the new link replaces the older live ones of its kind, and a mail that fails to send leaves them. Without it the older links stay valid until they expire.
- **`hasToken?(tokenHash: string, kind)`**: Optional. Whether a live (stored and unexpired) token of `kind` exists, leaving it in place. A mailed link opened in another browser than the one that asked for it shows the page naming the account only while its token is live, so a spent or expired link gets the plain page on GET and a 400 on POST. Without it that page is shown for any link, and a spent one fails on the POST.
- **`deleteUserOAuthAccounts(userId: string)`**: Deletes all OAuth provider links for `userId` (called when an unverified account is claimed via verified magic link or OAuth so a pre-account squatter cannot keep provider access).
- **`listOAuthAccounts?(userId)` / `deleteOAuthAccount?(userId, provider)`**: Optional. The account's provider links, oldest first, and the removal of its link to one provider (`true` when it had one); without them a signed-in account cannot list or unlink its providers.
- **`deleteUser(userId: string)`**: Permanently deletes the user and cascades sessions, OAuth accounts, verification tokens (matching both `userId` and email), TOTP, recovery codes, passkeys, org memberships, and pending invitations.
- **`exportUser(userId: string)`**: Returns a `UserExport` / `UserExportExt` with `passwordHash` and TOTP secrets stripped and only active non-expired sessions, or `null` if not found.
- **`listSessions(userId: string)`**: Returns active, non-expired `AuthSession` records for `userId`.
- **`pruneExpired(options?)`**: Deletes expired sessions, verification tokens, and expired org invitations, and, when `options.unverifiedCreatedBefore` is set, every unverified user created before that timestamp, cascading as `deleteUser` does, and, when `options.eventsBefore` is set, the activity events older than it. Invoked automatically on `pruneIntervalMs`.
- **`recordEvent?`, `listEvents?`, `getBan?`, `setBan?`, `clearBan?`**: Optional, for the activity log and bans (above). `deleteUser` removes an account's events and ban, and a session may carry `impersonatorId`, which the store must keep and return: `auth.actAs` reads the session back and throws `prunelle: ...` if it did not, rather than open what would pass for an ordinary session.

A store method that throws while prunelle reads, extends or drops a session, prunes, or closes the store is logged with `console.error` as `[prunelle/auth] could not <what>:` and the error, never with the token: a session that cannot be extended stays signed in until it expires. A store that is down logs on each request.

Seven optional methods make a check and its write one step, so two server instances, or a write from outside the app, cannot slip between them. Without them, prunelle reads then writes under a lock that only holds within one process, and `prunelle check` warns `[auth/store-not-atomic]` naming the ones the store lacks. `memoryAuthStore()`, `sqliteAuthStore()` and `postgresAuthStore()` implement all seven; implement each as one transaction:

- **`updateUserIfUnverified(id, updatedAt, patch)`** and **`deleteUserIfUnverified(id, updatedAt)`**: write or delete the user only while it is unverified and its `updatedAt` still matches, returning `true` when they did. The sign-up rollback uses them, so it never undoes a verification that landed meanwhile.
- **`advanceTotpStep(userId, step, updatedAt)`** (with TOTP): records `step` as the last code used only when it is newer than the stored one, returning `true` when it did, so a code is never accepted twice.
- **`enableTotp(record, codes)`** (with TOTP, optional and not warned about): stores the confirmed record and replaces the user's recovery codes as one transaction. Without it, confirming writes the codes first and the record second, so a failure between them leaves the enrollment pending. The three built-in stores implement it.
- **`advancePasskeyUsage(credentialId, signCount, lastUsedAt)`** (with passkeys): updates `signCount` and `lastUsedAt` only when the stored count is `0` (for counter-less authenticators when `signCount === 0` or advancing above `0`) or strictly below `signCount`, returning `true` when it did, so concurrent assertions cannot replay or regress the counter.
- **`deleteOAuthAccountIfOtherWayIn(userId, provider, { passkeys, email })`** (with `deleteOAuthAccount`): unlinks a provider unless that leaves the account with no password, no other provider, (when `passkeys` is true) no passkey and (when `email` is true, a mailer being set) no verified email, returning `'unlinked'`, `'not-linked'` or `'last-way-in'`, so two unlinks sent together cannot each leave the other as the way in.
- **`deletePasskeyIfOtherWayIn(userId, credentialId, { email })`** (with passkeys): removes a passkey unless that leaves the account with no password, no provider link, no other passkey and (when `email` is true) no verified email, returning `'deleted'`, `'not-found'` or `'last-way-in'`. `POST /auth/passkeys/delete` answers `409` `account.last-signin-method` for the last way in, like a provider unlink does, and the two cannot each leave the other as the way in.
- **`updateOrgMemberRoleIfNotLastOwner(orgId, userId, role)`**, **`removeOrgMemberIfNotLastOwner(orgId, userId)`** and **`deleteUserIfNotLastOwner(userId)`** (with organizations): change or remove a membership, or delete a user and their solo organizations, unless it leaves an organization with no owner.
