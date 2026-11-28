// Self-contained RGAA-accessible stylesheet (scoped under [data-pru-cms]) and progressive enhancement script.
// Served only on CMS routes so public pages ship 0 B of CMS CSS or JS.

export const CMS_CSS = `/* @prunellejs/cms — Prunelle book/editorial grammar RGAA-accessible dev UI */
[data-pru-cms] {
  color-scheme: light dark;
  --cms-bg: light-dark(#f8f4ee, #130e16);
  --cms-surface: light-dark(#fdfaf6, #1a1320);
  --cms-surface-alt: light-dark(#efe8e1, #241b2d);
  --cms-text: light-dark(#18111d, #f8f4ee);
  --cms-subtext: light-dark(#3d3045, #d6cbdf);
  --cms-muted: light-dark(#5a4b63, #b5a6c2);
  --cms-border: light-dark(#d9ced6, #2e2339);
  --cms-border-strong: light-dark(#8e7c8c, #6e5c80);
  --cms-accent: light-dark(#7a3667, #e5c068);
  --cms-accent-hover: light-dark(#692857, #edd085);
  --cms-accent-fill: light-dark(#18111d, #e5c068);
  --cms-on-primary: light-dark(#e5c068, #130e16);
  --cms-on-accent: light-dark(#f8f4ee, #130e16);
  --cms-iris: light-dark(#7a3667, #e5c068);
  --cms-pupil: light-dark(#18111d, #130e16);
  --cms-danger: light-dark(#b42318, #f58a8a);
  --cms-ok: light-dark(#2c6b3a, #7cc79a);
  --cms-focus: light-dark(#7a3667, #e5c068);
  --cms-radius: 2px;
  --cms-font-display: 'Fraunces', 'Iowan Old Style', 'Palatino Linotype', 'Liberation Serif', 'DejaVu Serif', Georgia, serif;
  --cms-font: 'Segoe UI Variable Text', 'Segoe UI', -apple-system, BlinkMacSystemFont, 'Helvetica Neue', 'Noto Sans', sans-serif;
  --cms-mono: ui-monospace, 'Cascadia Code', Menlo, Monaco, Consolas, monospace;
}

[data-pru-cms], [data-pru-cms] *, [data-pru-cms] *::before, [data-pru-cms] *::after {
  box-sizing: border-box;
}

[data-pru-cms] body {
  margin: 0;
  font-family: var(--cms-font);
  font-size: 0.9375rem;
  line-height: 1.6;
  background: var(--cms-bg);
  color: var(--cms-text);
  min-height: 100vh;
  -webkit-font-smoothing: antialiased;
}

[data-pru-cms] .cms-skip {
  position: absolute;
  left: -9999px;
  top: 0;
  background: var(--cms-accent-fill);
  color: var(--cms-on-primary);
  padding: 0.6rem 1rem;
  font-weight: 600;
  z-index: 1000;
  text-decoration: none;
  border-radius: 0 0 var(--cms-radius) 0;
}
[data-pru-cms] .cms-skip:focus {
  left: 0;
}

[data-pru-cms] :focus-visible {
  outline: 2px solid var(--cms-focus);
  outline-offset: 2px;
}

[data-pru-cms] a {
  color: inherit;
  text-decoration: underline 1px var(--cms-accent);
  text-underline-offset: 4px;
}
[data-pru-cms] a:hover {
  text-decoration-thickness: 2px;
}

[data-pru-cms] header.cms-header {
  background: var(--cms-bg);
  border-bottom: 1px solid var(--cms-text);
  padding: 0.9rem 1.75rem;
}

[data-pru-cms] .cms-header-inner {
  max-width: 72rem;
  margin: 0 auto;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem 1.5rem;
}

[data-pru-cms] .cms-brand {
  font-family: var(--cms-font-display);
  font-weight: 500;
  font-size: 1.25rem;
  letter-spacing: -0.02em;
  color: var(--cms-text);
  text-decoration: none;
  display: inline-flex;
  align-items: center;
  gap: 0.55rem;
}

[data-pru-cms] .cms-eye {
  width: 24px;
  height: 24px;
  flex: none;
  display: inline-grid;
  place-items: center;
  background: var(--cms-surface-alt);
  border-radius: 22%;
}
[data-pru-cms] .cms-eye > i {
  width: 70%;
  height: 70%;
  display: grid;
  place-items: center;
  overflow: hidden;
  background: var(--cms-iris);
  border-radius: 100% 0;
  transform: rotate(45deg);
}
[data-pru-cms] .cms-eye > i::after {
  content: '';
  width: 3px;
  height: 8px;
  border-radius: 50%;
  background: var(--cms-pupil);
  transform: rotate(-45deg);
}

[data-pru-cms] .cms-nav {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.65rem;
  font-size: 0.875rem;
  color: var(--cms-muted);
}

[data-pru-cms] main.cms-main {
  max-width: 72rem;
  margin: 0 auto;
  padding: 2rem 1.75rem 3.5rem;
}

[data-pru-cms] .cms-page-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 1rem;
  padding-bottom: 1rem;
  margin-bottom: 1.5rem;
  border-bottom: 1px solid var(--cms-border);
}

[data-pru-cms] h1 {
  margin: 0;
  font-family: var(--cms-font-display);
  font-weight: 500;
  font-size: 1.95rem;
  line-height: 1.18;
  letter-spacing: -0.02em;
}

[data-pru-cms] h2 {
  margin: 0 0 0.85rem;
  padding-bottom: 0.4rem;
  border-bottom: 1px solid var(--cms-text);
  font-family: var(--cms-font-display);
  font-weight: 500;
  font-size: 1.12rem;
  letter-spacing: -0.01em;
}

[data-pru-cms] .cms-muted {
  color: var(--cms-muted);
  font-size: 0.875rem;
  margin: 0;
}

[data-pru-cms] [data-ui="card"] {
  display: block;
  background: var(--cms-surface);
  border: 1px solid var(--cms-border);
  border-top: 1px solid var(--cms-text);
  border-radius: var(--cms-radius);
  padding: 1.25rem 1.35rem;
}

[data-pru-cms] .cms-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(18rem, 1fr));
  gap: 1.25rem;
}

[data-pru-cms] .cms-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin-bottom: 0.65rem;
}
[data-pru-cms] .cms-card-head h2 {
  margin: 0;
  padding-bottom: 0.35rem;
  width: 100%;
}

[data-pru-cms] .cms-card-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-top: 1.1rem;
  padding-top: 0.85rem;
  border-top: 1px solid var(--cms-border);
}

/* Badges: Prunelle margin dot + label */
[data-pru-cms] [data-ui="badge"] {
  display: inline-flex;
  align-items: center;
  gap: 0.38rem;
  padding: 0.1rem 0.45rem 0.1rem 0;
  font-family: var(--cms-font);
  font-size: 0.8125rem;
  font-weight: 500;
  color: var(--cms-subtext);
  white-space: nowrap;
}
[data-pru-cms] [data-ui="badge"]::before {
  content: '';
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--cms-accent);
  flex: none;
}

[data-pru-cms] [data-ui="button"] {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.4rem;
  min-height: 2.2rem;
  padding: 0 0.9rem;
  border-radius: var(--cms-radius);
  border: 0;
  box-shadow: inset 0 0 0 1px var(--cms-border-strong);
  background: transparent;
  color: var(--cms-text);
  font: 500 0.85rem/1 var(--cms-font);
  text-decoration: none;
  cursor: pointer;
  transition: box-shadow 140ms ease, background 140ms ease, color 140ms ease;
}
[data-pru-cms] [data-ui="button"]:hover:not(:disabled) {
  box-shadow: inset 0 0 0 1px var(--cms-text);
  background: var(--cms-surface-alt);
}
[data-pru-cms] [data-ui="button"][data-variant="primary"] {
  background: var(--cms-accent-fill);
  box-shadow: none;
  color: var(--cms-on-primary);
}
[data-pru-cms] [data-ui="button"][data-variant="primary"]:hover:not(:disabled) {
  background: color-mix(in srgb, var(--cms-accent-fill) 86%, var(--cms-bg));
  box-shadow: none;
}
[data-pru-cms] [data-ui="button"][data-variant="danger"] {
  background: transparent;
  box-shadow: inset 0 0 0 1px var(--cms-danger);
  color: var(--cms-danger);
}
[data-pru-cms] [data-ui="button"][data-variant="danger"]:hover:not(:disabled) {
  background: var(--cms-danger);
  box-shadow: none;
  color: var(--cms-on-accent);
}
[data-pru-cms] [data-ui="button"][data-size="sm"] {
  min-height: 1.85rem;
  padding: 0 0.65rem;
  font-size: 0.8rem;
}
[data-pru-cms] [data-ui="button"]:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

/* Notices: Prunelle 2px top rule in tone */
[data-pru-cms] [data-ui="notice"] {
  display: block;
  padding: 0.7rem 0 0.25rem;
  border-top: 2px solid var(--cms-border-strong);
  background: transparent;
  margin-bottom: 1.35rem;
  color: var(--cms-subtext);
}
[data-pru-cms] [data-ui="notice"][data-tone="error"] {
  border-top-color: var(--cms-danger);
  color: var(--cms-danger);
}
[data-pru-cms] [data-ui="notice"][data-tone="success"] {
  border-top-color: var(--cms-ok);
  color: var(--cms-ok);
}
[data-pru-cms] [data-ui="notice"] ul {
  margin: 0.45rem 0 0;
  padding-left: 1.25rem;
}

[data-pru-cms] .cms-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  margin-bottom: 1.15rem;
}

[data-pru-cms] .cms-search {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}
[data-pru-cms] .cms-search input[type="search"] {
  width: auto;
  min-width: 14rem;
}

[data-pru-cms] .cms-locales {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}

/* Tables: Prunelle 2px ink block rules */
[data-pru-cms] .cms-table {
  width: 100%;
  border-collapse: collapse;
  background: transparent;
  border-block: 2px solid var(--cms-text);
  font-variant-numeric: tabular-nums;
}
[data-pru-cms] .cms-table th,
[data-pru-cms] .cms-table td {
  text-align: left;
  padding: 0.7rem 0.9rem 0.7rem 0;
  border-bottom: 1px solid var(--cms-border);
}
[data-pru-cms] .cms-table th {
  border-bottom: 1px solid var(--cms-text);
  font-size: 0.8125rem;
  font-weight: 500;
  color: var(--cms-muted);
}
[data-pru-cms] .cms-table tr:last-child td {
  border-bottom: 0;
}
[data-pru-cms] code {
  font-family: var(--cms-mono);
  font-size: 0.86em;
  background: var(--cms-surface-alt);
  padding: 0.08rem 0.32rem;
  border-radius: var(--cms-radius);
}

[data-pru-cms] .cms-form {
  display: flex;
  flex-direction: column;
  gap: 1.2rem;
}

[data-pru-cms] [data-ui="field"] {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
}
[data-pru-cms] [data-ui="field"] label {
  font-weight: 500;
  font-size: 0.875rem;
}
[data-pru-cms] .cms-req {
  color: var(--cms-accent);
  margin-left: 0.2rem;
}
[data-pru-cms] input[type="text"],
[data-pru-cms] input[type="search"],
[data-pru-cms] input[type="date"],
[data-pru-cms] input[type="datetime-local"],
[data-pru-cms] input[type="email"],
[data-pru-cms] input[type="url"],
[data-pru-cms] input[type="number"],
[data-pru-cms] select,
[data-pru-cms] textarea {
  width: 100%;
  min-height: 2.25rem;
  padding: 0.42rem 0.65rem;
  border: 1px solid var(--cms-border-strong);
  border-radius: var(--cms-radius);
  background: var(--cms-surface);
  color: var(--cms-text);
  font: inherit;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}
[data-pru-cms] :is(input, select, textarea):hover {
  border-color: var(--cms-text);
}
[data-pru-cms] :is(input, select, textarea):focus {
  outline: none;
  border-color: var(--cms-accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--cms-accent) 22%, transparent);
}
[data-pru-cms] textarea {
  min-height: 6.5rem;
  resize: vertical;
}
[data-pru-cms] textarea.cms-md-input {
  min-height: 18rem;
  font-family: var(--cms-mono);
  font-size: 0.875rem;
  line-height: 1.6;
}
[data-pru-cms] :is(input, select, textarea)[aria-invalid="true"] {
  border-color: var(--cms-danger);
}
[data-pru-cms] .cms-hint {
  margin: 0;
  font-size: 0.8rem;
  color: var(--cms-muted);
}
[data-pru-cms] .cms-error {
  margin: 0;
  font-size: 0.82rem;
  font-weight: 500;
  color: var(--cms-danger);
}

[data-pru-cms] [data-ui="switch"] {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 0.6rem;
  min-height: 2.2rem;
  cursor: pointer;
  user-select: none;
  font-weight: 500;
}
[data-pru-cms] [data-ui="switch"] input[type="checkbox"] {
  position: absolute;
  opacity: 0;
  width: 1px;
  height: 1px;
  pointer-events: none;
}
[data-pru-cms] [data-ui="switch"] [data-part="track"] {
  position: relative;
  display: inline-block;
  width: 2.25rem;
  height: 1.25rem;
  border-radius: 999px;
  background: var(--cms-border-strong);
  flex-shrink: 0;
  transition: background 140ms ease;
}
[data-pru-cms] [data-ui="switch"] [data-part="track"]::after {
  content: '';
  position: absolute;
  top: 2px;
  left: 2px;
  width: calc(1.25rem - 4px);
  height: calc(1.25rem - 4px);
  border-radius: 50%;
  background: var(--cms-surface);
  transition: transform 140ms ease;
}
[data-pru-cms] [data-ui="switch"] input:checked + [data-part="track"] {
  background: var(--cms-accent);
}
[data-pru-cms] [data-ui="switch"] input:checked + [data-part="track"]::after {
  transform: translateX(1rem);
}
[data-pru-cms] [data-ui="switch"] input:focus-visible + [data-part="track"] {
  outline: 2px solid var(--cms-focus);
  outline-offset: 2px;
}

[data-pru-cms] fieldset.cms-fieldset {
  border: 0;
  border-top: 1px solid var(--cms-text);
  border-radius: 0;
  padding: 0.9rem 0 0.25rem;
  margin: 0.25rem 0 0;
  display: flex;
  flex-direction: column;
  gap: 0.9rem;
  background: transparent;
}
[data-pru-cms] fieldset.cms-fieldset > legend {
  font-family: var(--cms-font-display);
  font-size: 1rem;
  font-weight: 500;
  padding: 0 0.5rem 0 0;
}

[data-pru-cms] .cms-row {
  border: 1px solid var(--cms-border);
  border-radius: var(--cms-radius);
  padding: 0.9rem 1rem;
  background: var(--cms-bg);
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}
[data-pru-cms] .cms-row-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding-bottom: 0.45rem;
  border-bottom: 1px solid var(--cms-border);
}
[data-pru-cms] .cms-row-controls {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
}

[data-pru-cms] .cms-md-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  margin-bottom: 0.5rem;
}
[data-pru-cms] .cms-md-split {
  display: grid;
  grid-template-columns: 1fr;
  gap: 1rem;
}
[data-pru-cms] .cms-md-split[data-preview-open="true"] {
  grid-template-columns: repeat(auto-fit, minmax(20rem, 1fr));
}
[data-pru-cms] .cms-md-preview {
  border: 1px solid var(--cms-border);
  border-top: 2px solid var(--cms-text);
  border-radius: var(--cms-radius);
  padding: 1rem 1.15rem;
  background: var(--cms-bg);
  overflow-x: auto;
  min-height: 18rem;
}
[data-pru-cms] .cms-md-preview[hidden] {
  display: none;
}

[data-pru-cms] .cms-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.75rem;
  padding-top: 0.75rem;
  border-top: 1px solid var(--cms-border);
}

@media (prefers-reduced-motion: reduce) {
  [data-pru-cms] *, [data-pru-cms] *::before, [data-pru-cms] *::after {
    transition: none !important;
  }
}
`

export { CMS_JS } from './assets-js'
