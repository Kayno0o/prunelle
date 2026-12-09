import type { OAuthProfile } from '../../plugin-auth/src/index'
import { expect, spyOn, test } from 'bun:test'
import { createAuth, discord } from '../../plugin-auth/src/index'
import { testApp } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

const { minimalApp } = useTempFixtures('prunelle-auth-discord-banner-')

const DISCORD_USER = { id: '80351110224678912', email: 'nelly@example.com', verified: true, username: 'nelly', global_name: 'Nelly', avatar: 'a1', banner: 'b2c3', accent_color: 0x1ABC9C }

// Signs in through the callback route with Discord's two endpoints answered by a stub, and returns the profile `onOAuthSignIn` saw.
async function signInWithDiscord(user: Record<string, unknown>): Promise<OAuthProfile> {
  let seen: OAuthProfile | undefined
  const auth = createAuth({
    secret: 'discord-473-secret-at-least-32-bytes-long!',
    site: 'http://localhost',
    rateLimit: false,
    providers: [discord({ clientId: 'cid', clientSecret: 'csec' })],
    onOAuthSignIn: ({ profile }) => { seen = profile },
  })
  const app = await testApp({ root: minimalApp(), plugins: [auth] })
  const real = globalThis.fetch
  const stub = spyOn(globalThis, 'fetch').mockImplementation((async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === 'https://discord.com/api/oauth2/token')
      return Response.json({ access_token: 'tok' })
    if (url === 'https://discord.com/api/users/@me')
      return Response.json(user)
    return real(input, init)
  }) as typeof fetch)
  try {
    const start = await app.fetch('/auth/oauth/discord')
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!
    const cookie = start.headers.getSetCookie().map(h => h.split(';')[0]!).find(pair => pair.startsWith('pru_session_oauth='))!
    const callback = await app.fetch(`/auth/oauth/discord/callback?code=c1&state=${state}`, { headers: { cookie } })
    expect(callback.status).toBe(302)
    return seen!
  }
  finally {
    stub.mockRestore()
    await app.dispose()
    auth.dispose()
  }
}

test('#473 the Discord profile carries the banner URL and the accent colour', async () => {
  const profile = await signInWithDiscord(DISCORD_USER)
  expect(profile.bannerUrl).toBe('https://cdn.discordapp.com/banners/80351110224678912/b2c3.png')
  expect(profile.accentColor).toBe('#1abc9c')
})

test('#473 an account without a banner or accent colour gets neither', async () => {
  const { banner: _banner, accent_color: _accent, ...plain } = DISCORD_USER
  const profile = await signInWithDiscord({ ...plain, banner: null, accent_color: null })
  expect(profile.bannerUrl).toBeUndefined()
  expect(profile.accentColor).toBeUndefined()
})
