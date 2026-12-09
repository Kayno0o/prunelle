---
title: "@prunellejs/ui (6 Style Grammars)"
description: Platform-first headless UI primitives and pure CSS @layer pru-ui Style Grammars with zero JS styling runtime, tokenized per-component CSS, and one-file eject.
section: plugins
order: 1
---

**Tier: stable.** A breaking change waits for the next minor release, at most one every two weeks ([tiers](/docs/plugins/ecosystem#tiers)).

`@prunellejs/ui` pairs **platform-first headless TSX primitives** (zero-JS native HTML wherever the platform suffices: `<details name>`, `<dialog>`, `popover`, `<input type="checkbox">`) with **6 structurally distinct pure CSS `@layer pru-ui` Style Grammars**.

<Callout title="Try all 6 grammars live" tone="tip">
Visit the interactive [UI Grammars sandbox](/grammars) to switch this site between **Prunelle**, **Orbit**, **Editorial**, **Workshop**, **Console**, **Soft**, and **Bare** in real time.
</Callout>

## Setup

```ts
// prunelle.config.ts
import { ui } from '@prunellejs/ui/plugin'
import { defineConfig } from 'prunelle/config'

export default defineConfig({
  plugins: [ui({ grammar: 'prunelle' })],
})
```

Available grammars: `'prunelle'` · `'orbit'` · `'editorial'` · `'workshop'` · `'console'` · `'soft'` · `'bare'` · `false` (skip injecting CSS). Pass `emitGrammars: true` (or a grammar list) to also emit standalone `/grammars/<name>.css` files for runtime theme switching.

Built-in labels (the Dialog close button, Toaster's dismiss, Select's placeholder, the CommandPalette and DataTable texts) follow `lang` in `prunelle.config.ts` on single-locale apps (French for `'fr'` or `'fr-*'`, English otherwise, shipping only that one language), and automatically follow the active request locale (`ctx.locals.locale` / `<html lang>`) when `@prunellejs/i18n` is active. Each label prop still overrides them.

## Primitives

- **0 KB JS static & layout primitives**: `Stack`, `Cluster`, `Grid`, `Sidebar`, `Split`, `Button`, `Card` (`CardHeader`, `CardBody`, `CardFooter`), `Badge`, `Notice`, `Field` (`FieldContext` / `useFieldContext`), `Switch`, `Checkbox`, `RadioGroup`, `Progress`, `Accordion` (`AccordionItem`), `Popover`, `Dialog`, `Drawer`.
- **Auto-hydrated interactive islands**: `ControlledDialog` and `ControlledDrawer` (opened and closed programmatically through an `open` signal), `Tabs`, `Menu`, `Select`, `CommandPalette` (`⌘K` or `Ctrl+K`, which also hydrates it under `$hydrate="interaction"`; the results scroll within the viewport), `DataTable` (sort and filter ignoring accents, select one row or every filtered row and read the keys with `onSelect`, paginate; every row needs a unique `rowKey` or `id`), `Toaster` + `toast()` (an error toast stays until dismissed, the others as long as their text takes to read).
- **Headless signal behaviors**: `createDialog`, `createTabs`, and `createDataTable` let you build custom markup over the same accessible state machines.

`Dialog` and `Drawer` ship **0 KB** of JavaScript. Their trigger opens them via native browser invoker commands (`commandfor` and `command="show-modal"`), and the browser closes them on `Esc`, the close button, or a backdrop click (`closedby="any"`):

```tsx
import { Button, Dialog } from '@prunellejs/ui'

<Button commandfor="confirm-delete" command="show-modal" tone="danger">Delete</Button>
<Dialog id="confirm-delete" title="Delete project?" description="This cannot be undone.">
  <form method="post" action={deleteProject}>
    <Button type="submit" tone="danger">Confirm delete</Button>
  </form>
</Dialog>
```

`Menu`, `Select`, and `Popover` open in the browser's top layer so an ancestor with `overflow: hidden` never clips them. CSS anchor positioning places each menu below its trigger and flips it automatically when the viewport runs out of room.

Browsers that lack invoker commands or anchor positioning (such as Safari before 26.2 or Firefox before 147) dynamically load an 850-byte (gzipped) fallback; modern browsers fetch nothing. The `ui()` plugin wires this check automatically on any page using `commandfor`, `Menu`, `Select`, or `Popover`.

### Browser support

The grammars are written for Chrome or Edge 123, Firefox 125 and Safari 17.5 (Baseline 2024), with CSS nesting, `@layer` and `light-dark()`. A browser from Safari 16.5, Chrome 120 or Firefox 117 on, which is where iPhone 8 and X stop, still gets the whole look: each grammar repeats its `:root` colours under `@supports not (color: light-dark(...))`, resolved by `prefers-color-scheme` (about 120 bytes gzipped). `Menu`, `Select` and `Popover` need the `popover` attribute, so Safari 17 or Firefox 125. Older browsers still get every page's content, links and forms.

```tsx
import { Button, Card, CardBody, CardHeader, Switch } from '@prunellejs/ui'

export default function Settings() {
  return (
    <Card>
      <CardHeader>Preferences</CardHeader>
      <CardBody>
        <Switch name="dark" label="Dark mode" checked />
        <Button tone="accent">Save</Button>
      </CardBody>
    </Card>
  )
}
```

`Field` names its control and keeps the hint shown under an error, so a screen reader reads both. A `Select` gets its name the same way, or from `ariaLabel` when no `Field` wraps it (`prunelle check` warns when it has none), and it starts on its placeholder rather than on the first option. Before the island mounts, or with JS off, a `Select` is a native `<select>` with the same `name`, so a form still posts the choice; once hydrated the custom combobox replaces it and the native control stays as the hidden field. A `Button` with `href` and `disabled` renders a link that can neither be followed nor focused.

The `label` of a `Checkbox`, `Switch`, `RadioGroup` option and `Field` is text or markup, and it stays inside the `<label>` that names the control. A consent checkbox links to the privacy policy with `<Checkbox name="consent" label={<>I accept the <a href="/privacy">privacy policy</a></>} />`.

`Progress` renders a native `<progress>` named by its `label`. Omit `value` for an indeterminate loader; pass `value` for a determinate bar (`max` defaults to `100`):

```tsx
<Progress label="Building 48 pages" />
<Progress label="Deploying" value={62} />
```

In the `prunelle` grammar, the eye is the sole ornament: a radio is a shut eye that opens when checked, a switch knob opens its eye when on, an indeterminate `Progress` looks left, right, and blinks, and a determinate `Progress` widens its pupil to fill the eye. Titles use Fraunces (loaded via `@prunellejs/seo`'s `fonts`, with Georgia as fallback).

## Drag and drop

`@prunellejs/ui/dnd` reorders a list and moves items between the columns of a board, by mouse, pen, touch and keyboard. It sits on an entry of its own, so a page that never drags downloads none of it. Nothing is reordered behind your back: a drag only slides items out of the way, and the list changes once your callback has updated the signal that renders it.

`createSortable` reorders one vertical list. Put `sortable.item(id)` on each entry and `sortable.handle(id)` on the part a pointer grabs and a keyboard focuses (the entry itself works too):

```tsx
import { signal } from 'prunelle'
import { createSortable, moveItem } from '@prunellejs/ui/dnd'

export function Playlist() {
  const tracks = signal(['Intro', 'Verse', 'Chorus'])
  const sortable = createSortable({
    onReorder: ({ from, to }) => { tracks.value = moveItem(tracks.value, from, to) },
  })

  return (
    <ul>
      {tracks.value.map(name => (
        <li key={name} ref={sortable.item(name)}>
          <span ref={sortable.handle(name)}></span> {name}
        </li>
      ))}
    </ul>
  )
}
```

`createBoard` moves items between containers, each its own ordered list, and within them. Put `board.container(id)` on each column and `board.item(id, columnId)` on each card. `board.dragging.value` is the id being dragged, and `board.drop.value` is `{ container, index, bar }`, where the landing slot is and where to draw its insertion marker (viewport coordinates, for a `position: fixed` element):

```tsx
import { signal } from 'prunelle'
import { applyMove, createBoard } from '@prunellejs/ui/dnd'

export function Kanban() {
  const cards = signal<Record<string, string[]>>({ todo: ['Plan', 'Build'], done: ['Ship'] })
  const board = createBoard({
    onMove: (move) => { cards.value = applyMove(cards.value, move, card => card) },
  })

  return (
    <div>
      {Object.keys(cards.value).map(column => (
        <ul key={column} aria-label={column} ref={board.container(column)}>
          {cards.value[column]!.map(card => (
            <li key={card} tabindex="0" ref={board.item(card, column)}>{card}</li>
          ))}
        </ul>
      ))}
    </div>
  )
}
```

A callback may return a promise, to save the move before the next one: the list takes no other move until it settles.

- **Pointer**: a mouse or pen starts a drag after a 10px move, a touch after a 250ms hold, so a swipe still scrolls the page. Escape or a cancelled pointer drops nothing, and the click that ends a drag is swallowed. A handle takes `touch-action: none`.
- **Keyboard**: ArrowUp and ArrowDown on a focused handle move its item one place. On a board card, ArrowLeft and ArrowRight move it within its column and ArrowUp and ArrowDown into the column before or after, at the same slot. Arrow keys held with Ctrl, Alt, Meta or Shift stay the browser's.
- **Screen readers**: a move by key is announced through one polite live region, `Moved to 2 of 3`, and `Moved to Done, 2 of 3` into another column (a column is named by its `aria-label` or `aria-labelledby`). A bare handle gets `role="button"` and a name taken from its item (`Reorder Milk`); a handle with its own text or label is left alone. Both carry `aria-keyshortcuts`. Focus stays on the item after a keyed list re-renders it.
- **Labels**: `labels: { moved, movedTo, handle, handleItem }` on either option replaces the texts, with `{position}`, `{count}`, `{column}` and `{item}` slots. They follow the app's language like the other built-in labels, and French ships with the package.
- **Scrolling**: near the edge of a scrolling column, then of the scrolling element holding it, then of the page, the drag scrolls the first that has room, in both directions, faster the nearer the pointer gets. The board scrolls the column under the pointer, not the one the card came from.
- **Layout changes**: a board measures once per drag and again after a scroll, a resize or a change to a column's children. Call `board.remeasure()` if you change the layout some other way during a drag. A drag ends without a drop when its item leaves the page.

`moveItem(list, from, to)` and `applyMove(columns, move, idOf)` compute the new order without touching the old one.

## Tokenized architecture & per-route CSS

Every grammar is built on three layers inside `@layer pru-ui`:

1. **`base.css`**: `box-sizing`, `.pru-sr-only`, `prefers-reduced-motion`, `[hidden]`, and one consistent `:focus-visible` ring (`outline: 2px solid var(--ui-focus-color, var(--ui-accent, currentColor))`). No grammar ever removes focus outlines, preserving RGAA 10.7 across every theme.
2. **Per-component sheets (`components/<part>.css` + `themed/<part>.css`)**: structural layout, top-layer positioning, 44px mobile touch targets, and `--ui-*` token rules split into 22 component parts (`layout`, `button`, `card`, `badge`, `notice`, `consent`, `field`, `checkbox`, `switch`, `radio-group`, `progress`, `accordion`, `tabs`, `dialog`, `drawer`, `command`, `popover`, `menu`, `select`, `toast`, `close`, `datatable`).
3. **Thin grammar sheets (`grammars/<name>.css`)**: `:root` CSS custom properties plus the small rules a token cannot express (Prunelle's eye controls, Orbit's starfield, Console's `[badge]` brackets).

At build time, `ui()` scans each route's reachable imports so pages ship CSS only for the components they render (prunelle's `<ConsentBanner>`, `<ConsentPreferences>`, and `<CookieTable>` count, getting the `consent` and `datatable` parts; a namespace import of `prunelle` counts all three, and a dynamic `import()` or `require()` of `@prunellejs/ui` ships every part), and `prunelle build` consolidates local stylesheets into at most one site-wide cached sheet plus one per-route sheet. Across apps and this docs site, that cuts shipped CSS by **19%–45%** gzip (dropping docs pages from 3 linked sheets to 1). See [Benchmarks](/docs/production/benchmarks).

For custom tooling, `@prunellejs/ui/plugin` also exports `renderGrammarBaseCss(grammar)`, `renderGrammarPartsCss(grammar, parts)`, `UI_COMPONENT_PARTS`, and `UI_EXPORT_TO_PARTS`.

## Eject & own your CSS

Because every grammar compiles to pure CSS wrapped in `@layer pru-ui`, you can eject it into one standalone file anytime — and Tailwind utilities or your own stylesheet always win without `!important`:

```bash
prunelle ui-eject prunelle src/styles/ui.css
```
