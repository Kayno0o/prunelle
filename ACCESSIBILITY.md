# Accessibility

Prunelle is designed to help teams ship fast, accessible web applications by default — without fighting the browser platform or shipping megabytes of JavaScript.

## Goals & Standards

- **Target baseline**: [WCAG 2.2 Level AA](https://www.w3.org/TR/WCAG22/) across Prunelle's first-party UI library (`@prunellejs/ui`), starter templates (`prunelle new`), and documentation site (`docs/`).
- **Platform-first semantics**: Prefer native HTML elements and browser APIs over custom `<div>` reimplementations so keyboard behavior, focus management, top-layer stacking, and assistive technology announcements work reliably out of the box.
- **Progressive enhancement**: Pages render complete semantic HTML on the server (`0 KB` JS for static routes), forms work without JavaScript via server `action()` endpoints, and interactive islands hydrate progressively without blocking content.

## How Prunelle Implements Accessibility

### Core Framework (`prunelle`)
- **Document semantics**: Every HTML response sets `<html lang="...">` (configurable via `prunelle.config.ts` and localized automatically by `@prunellejs/i18n`) and deduplicates `<title>` / `<meta>` tags cleanly through `<Head>`.
- **Progressive forms**: Standard-Schema `action()` handlers accept standard HTML `<form method="post">` submissions with field-level validation feedback even when JavaScript is disabled or still loading.
- **Zero-JS navigation by default**: Standard `<a href>` navigation preserves native browser history, focus reset, and screen reader page-change announcements.

### UI Library (`@prunellejs/ui`)
- **Native browser primitives first**:
  - `Dialog` and `Drawer` use native `<dialog>` (`showModal()`, native `Escape` dismissal, inert background, top-layer stacking).
  - `Popover` uses the native HTML Popover API (`popover` / `popovertarget`).
  - `Accordion` uses native `<details>` / `<summary>`.
  - `Switch`, `Checkbox`, `RadioGroup`, and `Field` wrap real `<input>` and `<label>` controls with proper `for`/`id` association and `role="switch"` where appropriate.
- **Keyboard & ARIA patterns**:
  - Interactive widgets (`Tabs`, `Menu`, `Select`, `CommandPalette`, `DataTable`) implement keyboard navigation (`Arrow` keys, `Home`/`End`, `Enter`/`Space`, `Escape`), focus restoration, and WAI-ARIA attributes (`aria-selected`, `aria-expanded`, `aria-controls`, `aria-activedescendant`, `aria-sort`).
  - `Toaster` mounts two screen-reader-only live regions (`role="status"` and `role="alert"`) up front and announces each new toast through the matching region, with danger toasts staying until dismissed; the others stay long enough to read, pause while the stack is hovered or focused, and closing one moves focus to the next toast or back where it was.
  - Drag and drop (`@prunellejs/ui/dnd`) never needs a pointer: ArrowUp and ArrowDown on a focused handle reorder a list, and the arrow keys move a board card within and between columns. Each move is announced through one polite live region (`Moved to 2 of 3`, `Moved to Done, 2 of 3`) in the app's language, focus stays on the item, and a bare handle gets a button role and a name taken from its item.
  - `CopyButton` confirms in its text and through a polite live region mounted up front. `Tooltip` shows on hover and on focus, stays while the pointer is on it, is wired to its control with `aria-describedby`, and Escape dismisses it hovered or focused. `FileDrop` is a real file input laid over the zone, so Tab reaches it, Enter and Space open the picker, and rejected files are named in a live alert. `Pagination` is a `<nav>` of links with `aria-current="page"`, `Avatar` is named by the person's name, and `QrCode` carries a label.
- **Color, contrast & motion**:
  - All built-in Style Grammars (`prunelle`, `orbit`, `editorial`, `workshop`, `console`, `soft`) support both light and dark color schemes via CSS `light-dark()`. Each grammar's tokens give text 4.5:1 and control boundaries 3:1 in light and dark mode, measured by `packages/prunelle/tests/audit-ui.test.ts`; hover and active states are not measured. An active option, command item or tab carries a bar or ring of at least 3:1 (`--ui-it-hind`, `--ui-cmd-hind`, `--ui-tab-aind` in a grammar), a selected option is bold as well as tinted, and every control has a 3:1 boundary. Under Windows high contrast (`forced-colors: active`), which drops backgrounds and box-shadows, the highlighted item gets a `Highlight` outline, the active tab an underline, the switch track and thumb system colors, a filled button a border and a disabled control `GrayText`, from `base.css` and each themed sheet.
  - Visible `:focus-visible` outlines are never removed without a clear high-contrast replacement.
  - Animations respect `@media (prefers-reduced-motion: reduce)`.

## Expectations for Contributors

When opening a pull request that touches `@prunellejs/ui`, templates, or `docs/`:

1. **Keyboard test**: Verify every new or modified interactive control is reachable and operable using only `Tab`, `Shift+Tab`, `Enter`, `Space`, `Escape`, and arrow keys.
2. **Contrast check**: Verify text, icons, borders, and interactive states (default, hover, focus, disabled) remain legible in both **light** and **dark** modes.
3. **Semantic markup**: Use native elements (`<button>`, `<a>`, `<dialog>`, `<label>`, headings in order) before reaching for ARIA roles; always provide accessible names (`aria-label` or visible text) for icon-only controls.
4. **Automated tests**: Include Playwright assertions for keyboard navigation, focus handling, and ARIA states in `packages/prunelle/tests/ui.test.ts` when adding or changing UI primitives.

## Reporting Accessibility Issues

Accessibility defects are treated as bugs, not low-priority enhancements.

If you encounter a barrier in Prunelle, `@prunellejs/ui`, or the documentation site, please [open an issue](https://github.com/Kayno0o/prunelle/issues) (or on [Forgejo](https://git.kaynooo.fr/kaynooo/prunelle/issues)) with:

- The package, component, or docs page affected
- Browser, OS, and assistive technology used (e.g. NVDA, VoiceOver, Orca, keyboard-only, zoom/high-contrast mode)
- Steps to reproduce and the expected vs. actual behavior
