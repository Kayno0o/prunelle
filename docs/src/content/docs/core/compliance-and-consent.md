---
title: Compliance & Consent
description: Built-in French web law checks (RGAA, RGPD, LCEN) in prunelle check and one-declaration CNIL consent gating with 0 KB of client JS.
section: core
order: 7
---

Prunelle treats accessibility, privacy, and legal compliance as first-class build checks rather than third-party plugins. Static checks run in `prunelle check` and production `prunelle build` as actionable warnings (pass `prunelle check --strict` in CI to fail on warnings), and consent gating ships **0 KB** of browser JavaScript.

## French web law checks (RGAA, RGPD, LCEN)

Every rule reports the exact `file:line:col` and how to fix it:

| Rule | What it checks |
| :--- | :--- |
| `rgaa/img-alt` | `<img>` missing an `alt` attribute, or passing `alt={undefined}` / `alt={false}` (`alt=""`, `role="presentation"` and `aria-hidden="true"` are accepted for decorative images). |
| `rgaa/form-label` | `<input>` (except `hidden`, `submit`, `reset`, `button`, `image`), `<select>`, or `<textarea>` without an enclosing `<label>`, matching `<label for>`, `aria-label`, `aria-labelledby`, or `title`. A `<Select>` component is held to the same rule, `ariaLabel` included. A component named `Label` wraps its control like `<label>`, and `for={ids.name}` matches `id={ids.name}`. |
| `rgaa/accessible-name` | Empty or icon-only `<button>` or `<a>` with no visible text, `aria-label`, `aria-labelledby`, `title`, or labelled child image/icon; an `<svg role="img">` without `aria-label`, `aria-labelledby` or a `<title>` child. |
| `rgaa/duplicate-id` | Duplicate literal `id` attribute within the same component, or a static `id` inside `.map()` / `.flatMap()`. |
| `rgaa/positive-tabindex` | Positive `tabindex` (`> 0`), which disrupts natural keyboard focus order (use `0` or `-1`). |
| `rgaa/nested-control` | Interactive element (`<a>`, `<button>`, `<input>`, `<select>`, `<textarea>`, `<summary>`) nested inside `<a>`, `<button>`, or `<summary>`. |
| `rgaa/link-as-button` | `<a>` without `href` that has an `onClick` handler, or an `<a href="#">` or `href="javascript:..."` that goes nowhere (use `<button type="button">` or link to a page or an `#id`). |
| `rgaa/unknown-role` | Literal `role="..."` containing a token that is not a valid concrete WAI-ARIA role. |
| `rgaa/unknown-aria` | `aria-*` attribute name that is not a valid WAI-ARIA attribute. |
| `rgaa/invalid-aria-value` | Literal `aria-*` value that does not match its WAI-ARIA type (boolean, tristate, token enum, or numeric). |
| `rgaa/skipped-heading` | Downward heading level jump greater than 1 within a component (for example `<h1>` directly followed by `<h3>`). |
| `rgaa/table-without-header` | Data `<table>` with no `<th>` header cell (unless `role="presentation"` or `role="none"`). |
| `rgaa/fieldset-without-legend` | `<fieldset>` without a `<legend>` element. |
| `rgaa/click-without-key` | `onClick` on a non-interactive HTML element without `onKeyDown`, `onKeyUp`, or `onKeyPress`. |
| `rgaa/role-without-focus` | An operable role (`button`, `link`, `checkbox`, `switch`, `radio`, `slider`, `spinbutton`, `textbox`, `searchbox`, `combobox`, `tab`) on a non-native element without `tabIndex`, so the keyboard cannot reach it. |
| `rgaa/mouse-only` | `onMouseEnter` / `onMouseOver` without `onFocus` / `onFocusIn`, or `onMouseLeave` / `onMouseOut` without `onBlur` / `onFocusOut`. Items of a composite widget (`option`, `menuitem`, `treeitem`, `row`, `gridcell`, `tab`) are left alone. |
| `rgaa/frame-title` | `<iframe>` without a `title`, `aria-label` or `aria-labelledby`, unless `aria-hidden="true"`. |
| `rgaa/empty-heading` | `<h1>` to `<h6>` with no text, expression child or `aria-label`. |
| `rgaa/autocomplete` | An `<input type="email">`, `<input type="tel">`, or a text `<input>` or `<select>` named for personal data (`email`, `phone`, `name`, `given-name`, `family-name`, `address`, `postal-code`, `city`, `country`, `username`, `organization`) without `autocomplete`; the warning names the token to add. |
| `rgaa/generic-link-text` | A link whose whole text says nothing of its target once read alone, as a screen reader lists links: `ici`, `cliquez ici`, `en savoir plus`, `lire la suite`, `voir plus`, `click here`, `read more`, `learn more` and the like, punctuation and arrows aside. A link with an `aria-label`, or whose text holds a component or an expression, is left alone. |
| `rgaa/video-captions` | `<video>` with no `<track kind="captions">` or `kind="subtitles"` child. A muted video with no `controls` (a background loop) and an `aria-hidden` one are left alone, and so is one whose tracks come from a component or an expression. |
| `rgaa/table-caption` | Data `<table>` with no `<caption>`, `aria-label` or `aria-labelledby` (unless `role="presentation"` or `role="none"`). |
| `rgaa/skip-link` | A `_layout.tsx` that renders a `<header>` or a `<nav>` with no link to an anchor of the page (`<a href="#main">`) in it or in a layout above it, so a keyboard user tabs through them on every page. Reported by `prunelle check` and `prunelle build`. |
| `rgaa/page-title` | A page that neither it, its layouts nor a component they render give a `<Head><title>`; a component or an expression inside `<Head>` counts as one. Reported by `prunelle check` and `prunelle build`, and left to `@prunellejs/seo`'s `missing-title` when that plugin is there. |
| `rgaa/contrast` | A rule of the app's own stylesheets (`src/` and `public/`) that sets both `color` and `background-color` (or a plain-colour `background`) under 4.5:1, or under 3:1 for large text (from `24px`, or `18.66px` bold). Custom properties declared on `:root` or `html` in the same stylesheet resolve, and each scheme is checked: `@media (prefers-color-scheme)`, `[data-theme]`, `.dark` / `.light` and `light-dark()`. A value it cannot read (a token from another stylesheet, a gradient, a translucent colour, `oklch()`) skips the rule. Reported by `prunelle check` and `prunelle build`. |
| `rgaa/document-lang` | No `lang` in `prunelle.config.ts` and no `@prunellejs/i18n` to set it per request, so every page says `<html lang="en">` and `@prunellejs/ui` labels stay English. Set `lang` to the language the pages are written in. |
| `rgaa/autofocus` | `autofocus` / `autoFocus` attribute that moves keyboard focus unexpectedly on page load. |
| `rgaa/meta-refresh` | `<meta http-equiv="refresh">` automatic redirect or reload. |
| `rgesn/autoplay` | `<video>` or `<audio>` with `autoplay` (or `autoPlay={true}`), which downloads and plays its media before anyone asks; `autoplay={false}` and a dynamic value are left alone. |
| `rgesn/img-size` | `<img>` without both `width` and `height`, so the browser cannot reserve its box (an `<img>` with a spread, and `<Img>` / `<Picture>` from `@prunellejs/images`, are left alone). |
| `rgesn/img-sizes` | `<img srcset>` or `<source srcset>` listing width descriptors (`480w`) without `sizes`, so the browser assumes `100vw` and fetches the widest file. An element with a spread (`{...props}`) is left alone, as `sizes` may come from it. |
| `rgesn/large-public-file` | A file in `public/` (or your `publicDir`) over 1 MB, served as is to every visitor showing it. |
| `rgesn/declaration` | An eco-design declaration (`/ecoconception`, `/declaration-ecoconception` or `/eco-design`) still holding a `[à compléter` placeholder from `prunelle eco --declaration`. |
| `rgesn/island-by-value` | An imported island read as a value (`const D = Counter`, `{ C: Counter }`, `c={Counter}`) rather than rendered as `<Counter />`: what holds it hydrates whole as an island and ships its code. Reported by `prunelle check` and by a production `prunelle build`. Ignoring one read leaves the other reads of the same island reported. |
| `rgesn/island-schema-weight` | An island imports an app file that imports a validation library (zod, valibot, arktype or yup), so the island ships the library whole: the bundler keeps every top-level `z.object(...)` of a file, used or not. Move what the island needs into a file without schemas. An island that calls the library itself is left alone. Reported by `prunelle check` and by a production `prunelle build`, which adds the gzip weight; `// prunelle-ignore rgesn/island-schema-weight` above the import silences it. |
| `rgpd/third-party-url` | Third-party URL on `<script src>`, `<link rel="stylesheet\|preload\|preconnect\|dns-prefetch\|modulepreload\|prefetch\|prerender\|icon\|apple-touch-icon\|manifest">`, `<iframe src>`, `<img src/srcset>`, `<video src/poster>`, `<audio>`, `<source>`, `<track>`, `<object data>`, `<embed>`, SVG `<image>`/`<use>`/`<feImage>` `href`, a `style` attribute's `url(...)`, or CSS `@import`/`url(...)` in `src/` or in the CSS files of `public/` (your `publicDir`), outside `<ConsentGate>` (same-origin `site` and `localhost` are excluded). The check reads strings, the leading text of a template literal in `src`, `href`, `poster` or `data`, every text segment of one in `style` (so `` `url(https://cdn.example.com/${id}.png)` `` and a `url(...)` after a `${...}` are found), and both sides of `a ? b : c` and `a ?? b`. A value the source does not show (a variable, a member such as `post.cover`, a call, or a template literal that starts with `${...}`) on one of these attributes is reported too, as `<img src={...}>`: prunelle cannot tell whether it leaves the site, so gate it, self-host it, or add `// prunelle-ignore rgpd/third-party-url` when it always stays on this site. A component is checked for a literal third-party URL in its `src`, `href` or `url` prop (`<Video src="https://cdn.example.com/a.mp4" />`), since it may load it; a link component (`Link`, `NavLink`, `A`, `Anchor`) only takes the visitor away, so its `href` is left alone. A prop of any other name is reported when the component's own JSX hands it straight to the `src` of an `<img>`, `<iframe>`, `<script>`, `<source>` and the like (`props.cover` or a destructured `cover`), whether the component is yours or comes from a package such as `@prunellejs/ui`: `<Card cover="https://cdn.example.com/a.png" />` is reported at that line, as `<img src="...">` would be, and the component itself, which only passes the value on, is not. A prop the component renders only inside its own `<ConsentGate>` is not reported at all, `src`, `href` and `url` included. prunelle follows one level: a prop a component hands on to another component is not followed, and a value that is not a literal (`cover={post.cover}`) is not reported. A `<ConsentGate category="essential">` always renders its children, so it does not count as a gate. |
| `rgpd/consent-retention` | `consent.maxAge` keeps the visitor's choice longer than the 6 months (`15552000` seconds) the CNIL recommends before asking again. |
| `rgpd/consent-preferences` | `consent` is configured and `<ConsentBanner>` is used, but no file renders `<ConsentPreferences>`: the banner disappears once the visitor chose, so nothing lets them change or withdraw it. Reported once, at the first banner. |
| `rgpd/cookie-category` | `consent` is configured and `ctx.cookies.set(name, value)` or `cookies.set(name, value, { ... })` has no `category`, so the cookie counts as essential and is set before the visitor chose. Options held in a variable or spread are not read, so they are not reported. |
| `rgpd/cookie-purpose` | `cookies.set(name, value, { ... })` whose name, `purpose`, `category` or lifetime prunelle cannot read from the source (a variable, a call, a spread), so `<CookieTable>` shows `[to fill in: ...]` in its place. Two calls for the same name count as one, each filling what the other leaves out. |
| `lcen/legal-notice` | Page app missing a legal notice route (`/mentions-legales`, `/legal`, `/legal-notice`, `/imprint`, `/impressum`, localized variants like `/fr/mentions-legales` or `/[lang]/mentions-legales`, or custom `compliance.legalNotice`), a legal notice route that renders no text (JSX with no text, no `{...}` expression and no component), or one that still holds a `[to fill in` placeholder from the `prunelle new` template. Skipped for API-only apps. |
| `rgpd/privacy-notice` | A `.tsx` file in `src/` has an `<input>` collecting an email or a phone number (`type="email"`, `type="tel"`, or `name="email"`, `"phone"` or `"tel"`, read from the parsed JSX, so a commented-out input does not count) and the app has no privacy notice route (`/privacy`, `/privacy-policy`, `/confidentialite`, `/politique-de-confidentialite`, `/donnees-personnelles`, `/datenschutz`, their localized variants, or custom `compliance.privacyNotice`), or a privacy notice route still holds a `[to fill in` placeholder, or a `[à compléter` one from `prunelle rgpd --draft`, outside a comment. `prunelle-ignore` works on both, and on the notice placeholders of the other `lcen`, `rgaa` and `rgesn` pages. The `app` template ships `/privacy`, written for what `@prunellejs/auth` stores, and links it under its sign-up form. |
| `rgaa/accessibility-statement` | When `compliance: { publicBody: true }` is set, missing an accessibility statement route (`/accessibilite`, `/accessibility`, `/declaration-accessibilite`, or `/accessibility-statement`). On any site, a statement route still holding `[à compléter : ...]` from `prunelle a11y --draft`. |

<Callout title="Runtime RGAA audit" tone="tip">
Static JSX checks pair with the built-in `prunelle a11y` command, which runs `axe-core` in Chromium and drafts an editable RGAA 4.1.2 declaration at `src/routes/accessibilite.tsx`. See [CLI & Testing](/docs/production/cli-and-testing).
</Callout>

## Silencing warnings

Silence a rule explicitly in `prunelle.config.ts` or inline with a comment naming the rule:

```ts
// prunelle.config.ts
import { defineConfig } from 'prunelle/config'

export default defineConfig({
  compliance: {
    publicBody: false,
    legalNotice: '/mentions-legales', // or false to disable lcen/legal-notice
    privacyNotice: '/confidentialite', // or false to disable rgpd/privacy-notice
    ignore: ['rgaa/img-alt'],
  },
})
```

```tsx
{/* prunelle-ignore rgaa/img-alt */}
<img src="/generated.png" />

// Or at the top of a file:
// prunelle-ignore-file rgpd/third-party-url
```

Files under `node_modules` are never reported, so an installed library cannot warn about its own markup. A package linked from a workspace lives outside `node_modules` and is checked as the app's own code.

The form check's warnings are silenced the same way: `action/unguarded-public-form` (a public form whose action has no `protect`, no rate limit and no middleware), `form/invalid-option`, `form/schema-unsupported` and `form/unchecked` (an action module that fails to import in `prunelle check`, named with its error, so the forms posting to it go unchecked; silencing one form leaves the warning on the others). Put the comment on the line above the `<form>` or `<option>`:

```tsx
{/* prunelle-ignore action/unguarded-public-form */}
<form action={forget} method="post">
```

A form error, such as a field missing from the action's schema, cannot be silenced.

A plugin's warning is silenced by the tag it prints, in `compliance.ignore`: `ignore: ['pwa/manifest-missing']` for an app that uses `@prunellejs/pwa` for push alone and ships no manifest. The tags are typed from the plugins the config imports, so a misspelt one fails the typecheck. A plugin warning is reported at `prunelle.config.ts:1:1`, so it has no line for a comment to sit on.

## One-declaration CNIL consent (`consent` & `<ConsentGate>`)

Declare your non-essential cookie and embed categories once in `prunelle.config.ts`. Prunelle wires everything automatically with **0 KB of browser JS**:

- A CSRF-protected `POST /_pru/consent` endpoint supporting both zero-JS HTML `<form>` posts (`303` redirect) and JSON (`200`).
- An `HttpOnly; SameSite=Lax` cookie (`pru_consent` by default, `180`-day CNIL retention).
- `ctx.consent` on every request (`decided`, `categories`, `has(category)`, `all()`).
- Automatic enforcement on `ctx.cookies.set(name, val, { category })`, refusing non-essential cookies until the visitor grants that category. A cookie set with no `category` counts as essential: `prunelle check` warns about it (`rgpd/cookie-category`) and `prunelle dev` warns once.
- When the visitor withdraws a category, the endpoint expires the cookies of that category the request still carries. It knows the cookies this server process set under each category, so one set before a restart is left to expire on its own.
- Server-only `<ConsentGate category="..." fallback={...}>` (refused inside islands so third-party markup never leaks to the browser before consent).
- Server-only `<ConsentBanner>`, shown until the visitor decides, and `<ConsentPreferences>`, which shows the choice in force so it can be withdrawn as easily as it was given.
- Server-only `<CookieTable>`, the list of every cookie the site sets that the CNIL asks a cookie policy to give.

```ts
// prunelle.config.ts
import { defineConfig } from 'prunelle/config'

export default defineConfig({
  consent: {
    categories: {
      analytics: 'Audience measurement',
      media: 'External video embeds',
    },
  },
})
```

```tsx
// src/routes/index.tsx
import type { RouteContext } from 'prunelle'
import { ConsentBanner, ConsentGate } from 'prunelle'

export function load(ctx: RouteContext) {
  // Refused until the visitor grants 'analytics' consent
  ctx.cookies.set('visitor_id', 'v_123', { category: 'analytics' })
}

export default function Home() {
  return (
    <main>
      <ConsentGate category="media" fallback={<p>Accept media cookies to load this video.</p>}>
        <iframe src="https://video.example.com/embed/demo" title="Demo video" />
      </ConsentGate>
      <ConsentBanner policyHref="/cookies" />
    </main>
  )
}
```

`<ConsentBanner>` renders nothing once the visitor has decided. Until then it shows a zero-JS form with Refuse all and Accept all side by side, and the categories, by their labels, behind a "Choose" disclosure. Its texts follow `lang` in `prunelle.config.ts`: French (`Tout refuser`, `Tout accepter`, `Choisir`, ...) when it is `fr` or `fr-CA`, English otherwise. Pass `title`, `accept`, `refuse`, `choose`, `save`, `legend`, `policyLabel` and the body as children to change any of them. Put `<ConsentPreferences />` on the cookie policy page, so a visitor can change their choice there (`prunelle check` warns, as `rgpd/consent-preferences`, when a banner has no such page). It renders the same form with each category's current state ticked, with the same default texts.

The cookie keeps the time of the choice (`ctx.consent.decidedAt`) and the policy `version` from the config. Set `consent.version` and change it when the cookie policy changes: every visitor is then asked again. A choice older than `consent.maxAge` counts as no choice too, even when the browser kept the cookie. A custom form works the same way: category checkboxes (`<input type="checkbox" name="categories" value="analytics" />`) post to `/_pru/consent`, or send JSON with `{ categories: { analytics: true, media: false } }`, `{ acceptAll: true }`, or `{ rejectAll: true }`.

## Listing the cookies

The CNIL asks the cookie policy to give each cookie with its purpose, its category and how long it lives. `<CookieTable />` renders that list as a table, with no JavaScript, in French when `lang` is `fr`:

```tsx
// src/routes/cookies.tsx
import { ConsentPreferences, CookieTable } from 'prunelle'

export default function Cookies() {
  return (
    <main>
      <h1>Cookies</h1>
      <CookieTable />
      <ConsentPreferences />
    </main>
  )
}
```

It lists prunelle's own cookies (`pru_consent` when `consent` is configured, and the 60-second `__pru_action_err` that carries a form error back to its page once the app has an action), those of each plugin, and the app's. `@prunellejs/auth` lists its session cookie, under its `__Host-` name when `site` is https, and its two-step, passkey and, with an OAuth provider, OAuth cookies; `@prunellejs/analytics` lists its `pru_no_count` opt-out cookie.

`prunelle build` reads the app's cookies from its `cookies.set` calls. Give each one a `purpose`, which is only read for the table and never sent to the browser:

```ts
ctx.cookies.set('theme', 'dark', { category: 'essential', purpose: 'Keeps the chosen theme.', maxAge: 60 * 60 * 24 * 365 })
```

A cookie with no `maxAge` and no `expires` is listed as lasting the browser session. A name, purpose, category or `maxAge` held in a variable cannot be read, so its cell shows `[to fill in: purpose]` (`[à compléter : finalité]` in French) and `prunelle check` reports the call as `rgpd/cookie-purpose`. A plugin lists its own cookies in its `cookies` field ([plugin API](/docs/production/plugin-api)). Pass `caption` to change the table's caption.

## Drafting the privacy notice

The RGPD asks a site to tell people, when it collects their data, what it does with it (art. 13), and asks the controller to keep a record of each processing (art. 30). `prunelle rgpd` lists what prunelle can see of both:

```sh
prunelle rgpd                                          # List the processing found
prunelle rgpd --draft --org "Acme" --contact dpo@acme.fr  # Write the notice and the record
```

The list comes from two places:

- Each plugin's `processing`. `@prunellejs/auth` declares accounts and sessions, following `storeIp`, `storeUserAgent` and its lifetimes. `@prunellejs/analytics` declares what it sends the provider, with consent as the legal basis when counting waits for it. `@prunellejs/files` declares the files it keeps.
- Each `.tsx` file with a form holding an email or phone `<input>`, listed with every named field of the form. A form posting under a plugin's path, such as the sign-in form posting to `/auth/signin`, belongs to that plugin and is not listed twice.

`--draft` writes two files, both in French:

- `src/routes/confidentialite.tsx`, the privacy notice. It is prerendered and holds each processing with its purpose, data, people, legal basis, retention and recipients, then `<CookieTable />`, the rights and the CNIL complaint.
- `registre-des-traitements.md`, the record of processing, at the app root. It is for the controller and the CNIL, so it stays out of the site and is versioned beside the code.

Whatever nobody declared, such as the legal basis of a contact form or the host's name, is left as `[à compléter : ...]`. `prunelle check` reports the notice until none is left (`rgpd/privacy-notice`). `--draft` writes neither file when one already exists, unless you pass `--force`.

For eco-design budgets and GreenIT EcoIndex scoring, see [Eco-design & RGESN](/docs/production/eco-design).
