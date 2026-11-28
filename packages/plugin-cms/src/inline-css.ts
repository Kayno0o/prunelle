// Shadow DOM stylesheet for @prunellejs/cms dev in-page editing overlay.
// Styled in Prunelle's own book/editorial grammar: Porcelaine paper & plum in light,
// Velours & gold in dark, rules instead of heavy boxes, nearly square 2px corners,
// underline tabs, and inverted ink/paper toasts. Ships 0 B to production pages.

export const INLINE_CMS_CSS = `/* @prunellejs/cms — Prunelle editorial grammar Shadow DOM UI */
:host {
  position: fixed;
  inset: 0;
  z-index: 2147483640;
  pointer-events: none;
  color-scheme: light dark;
  --cms-paper: light-dark(#f8f4ee, #130e16);
  --cms-surface: light-dark(#fdfaf6, #1a1320);
  --cms-surface-strong: light-dark(#efe8e1, #241b2d);
  --cms-ink: light-dark(#18111d, #f8f4ee);
  --cms-subtext: light-dark(#3d3045, #d6cbdf);
  --cms-muted: light-dark(#5a4b63, #b5a6c2);
  --cms-line: light-dark(#d9ced6, #2e2339);
  --cms-line-strong: light-dark(#8e7c8c, #6e5c80);
  --cms-accent: light-dark(#7a3667, #e5c068);
  --cms-accent-hover: light-dark(#692857, #edd085);
  --cms-accent-fill: light-dark(#18111d, #e5c068);
  --cms-on-primary: light-dark(#e5c068, #130e16);
  --cms-on-accent: light-dark(#f8f4ee, #130e16);
  --cms-accent-soft: light-dark(rgba(122, 54, 103, 0.08), rgba(229, 192, 104, 0.11));
  --cms-accent-soft-hover: light-dark(rgba(122, 54, 103, 0.15), rgba(229, 192, 104, 0.19));
  --cms-ok: light-dark(#2c6b3a, #7cc79a);
  --cms-ok-inv: light-dark(#7cc79a, #2c6b3a);
  --cms-warning: light-dark(#9a6700, #f2a65a);
  --cms-danger: light-dark(#b42318, #f58a8a);
  --cms-danger-inv: light-dark(#f58a8a, #b42318);
  --cms-iris: light-dark(#7a3667, #e5c068);
  --cms-pupil: light-dark(#18111d, #130e16);
  --cms-shadow: light-dark(0 10px 28px rgba(24, 17, 29, 0.14), 0 12px 34px rgba(0, 0, 0, 0.45));
  --cms-radius: 2px;
  --cms-font-display: 'Fraunces', 'Iowan Old Style', 'Palatino Linotype', 'Liberation Serif', 'DejaVu Serif', Georgia, serif;
  --cms-font: 'Segoe UI Variable Text', 'Segoe UI', -apple-system, BlinkMacSystemFont, 'Helvetica Neue', 'Noto Sans', sans-serif;
  --cms-mono: ui-monospace, 'Cascadia Code', Menlo, Consolas, 'DejaVu Sans Mono', monospace;
  font-family: var(--cms-font);
  font-size: 13.5px;
  line-height: 1.5;
  color: var(--cms-ink);
  -webkit-font-smoothing: antialiased;
}

*, *::before, *::after {
  box-sizing: border-box;
}

:focus-visible {
  outline: 2px solid var(--cms-accent);
  outline-offset: 2px;
}

[hidden] {
  display: none !important;
}

/* Highlight overlay layer for Edit-on-Page mode */
.pru-hl-layer {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 1;
}

.pru-hl-box {
  position: fixed;
  pointer-events: auto;
  border: 1.5px dashed var(--cms-accent);
  border-radius: var(--cms-radius);
  background: var(--cms-accent-soft);
  cursor: pointer;
  transition: background 140ms ease, border-color 140ms ease;
}

.pru-hl-box:hover,
.pru-hl-box:focus-visible {
  border-style: solid;
  background: var(--cms-accent-soft-hover);
}

.pru-hl-tag {
  position: absolute;
  top: -1px;
  right: -1px;
  display: inline-flex;
  align-items: center;
  padding: 0.1rem 0.48rem;
  border-radius: 0 0 0 var(--cms-radius);
  background: var(--cms-accent);
  color: var(--cms-on-accent);
  font-family: var(--cms-font);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
  white-space: nowrap;
}

/* Active inline text editor bar anchored beside the edited element */
.pru-inline-bar {
  position: fixed;
  z-index: 4;
  pointer-events: auto;
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  min-width: 15.5rem;
  max-width: min(26rem, calc(100vw - 1.5rem));
  padding: 0.55rem 0.75rem;
  border-radius: var(--cms-radius);
  border: 1px solid var(--cms-ink);
  background: var(--cms-paper);
  color: var(--cms-ink);
  box-shadow: var(--cms-shadow);
}

.pru-inline-bar-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}

.pru-inline-label {
  font-family: var(--cms-font-display);
  font-size: 13px;
  font-weight: 500;
  color: var(--cms-subtext);
}

.pru-inline-actions {
  display: flex;
  align-items: center;
  gap: 0.4rem;
}

/* Floating bottom-right editorial toolbar */
.pru-bar {
  position: fixed;
  right: 1rem;
  bottom: 1rem;
  z-index: 3;
  pointer-events: auto;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  max-width: calc(100vw - 2rem);
  padding: 0.42rem 0.65rem;
  border-radius: var(--cms-radius);
  border: 1px solid var(--cms-ink);
  background: var(--cms-paper);
  color: var(--cms-ink);
  box-shadow: var(--cms-shadow);
}

.pru-bar[data-drawer-open="true"] {
  right: calc(min(440px, 100vw) + 1rem);
}

.pru-brand {
  display: inline-flex;
  align-items: center;
  gap: 0.42rem;
  padding-right: 0.2rem;
  font-family: var(--cms-font-display);
  font-weight: 500;
  font-size: 14.5px;
  letter-spacing: -0.015em;
  white-space: nowrap;
}

/* Prunelle almond eye mark */
.pru-eye {
  width: 20px;
  height: 20px;
  flex: none;
  display: inline-grid;
  place-items: center;
  background: var(--cms-surface-strong);
  border-radius: 22%;
}

.pru-eye > i {
  width: 70%;
  height: 70%;
  display: grid;
  place-items: center;
  overflow: hidden;
  background: var(--cms-iris);
  border-radius: 100% 0;
  transform: rotate(45deg);
}

.pru-eye > i::after {
  content: '';
  width: 2.5px;
  height: 7px;
  border-radius: 50%;
  background: var(--cms-pupil);
  transform: rotate(-45deg);
}

.pru-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--cms-accent);
  flex-shrink: 0;
}

.pru-dot[data-dirty="true"] {
  background: var(--cms-warning);
}

.pru-entry-select {
  max-width: 14.5rem;
  height: 28px;
  padding: 0 0.55rem;
  border-radius: var(--cms-radius);
  border: 1px solid var(--cms-line-strong);
  background: var(--cms-surface);
  color: var(--cms-ink);
  font-family: var(--cms-mono);
  font-size: 11.5px;
}

.pru-entry-select:hover {
  border-color: var(--cms-ink);
}

.pru-entry-badge {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.15rem 0.5rem;
  border-radius: var(--cms-radius);
  background: var(--cms-surface-strong);
  font-family: var(--cms-mono);
  font-size: 11.5px;
  color: var(--cms-subtext);
  max-width: 14.5rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pru-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.35rem;
  min-height: 30px;
  padding: 0 11px;
  border-radius: var(--cms-radius);
  border: 0;
  box-shadow: inset 0 0 0 1px var(--cms-line-strong);
  background: transparent;
  color: var(--cms-ink);
  font: 500 12.5px/1 var(--cms-font);
  text-decoration: none;
  cursor: pointer;
  white-space: nowrap;
  transition: box-shadow 140ms ease, background 140ms ease, color 140ms ease;
}

.pru-btn:hover:not(:disabled) {
  box-shadow: inset 0 0 0 1px var(--cms-ink);
  background: var(--cms-surface-strong);
}

.pru-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.pru-btn-primary,
.pru-btn[aria-pressed="true"] {
  background: var(--cms-accent-fill);
  box-shadow: none;
  color: var(--cms-on-primary);
}

.pru-btn-primary:hover:not(:disabled),
.pru-btn[aria-pressed="true"]:hover:not(:disabled) {
  background: color-mix(in srgb, var(--cms-accent-fill) 86%, var(--cms-paper));
  box-shadow: none;
}

.pru-btn-ghost {
  box-shadow: none;
  padding-inline: 3px;
  text-decoration: underline 1px var(--cms-accent);
  text-underline-offset: 4px;
}

.pru-btn-ghost:hover:not(:disabled) {
  box-shadow: none;
  background: transparent;
  text-decoration-thickness: 2px;
}

.pru-btn-danger {
  background: transparent;
  box-shadow: inset 0 0 0 1px var(--cms-danger);
  color: var(--cms-danger);
}

.pru-btn-danger:hover:not(:disabled) {
  background: var(--cms-danger);
  box-shadow: none;
  color: var(--cms-on-accent);
}

.pru-btn-sm {
  min-height: 26px;
  padding: 0 9px;
  font-size: 12px;
}

/* Right-docked slide-over inspector drawer (rules instead of boxes) */
.pru-drawer {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  width: min(440px, 100vw);
  z-index: 3;
  pointer-events: auto;
  display: flex;
  flex-direction: column;
  background: var(--cms-paper);
  border-left: 1px solid var(--cms-ink);
  box-shadow: var(--cms-shadow);
}

.pru-drawer-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 1rem 1.2rem 0.85rem;
  border-bottom: 1px solid var(--cms-ink);
}

.pru-drawer-title-wrap {
  min-width: 0;
}

.pru-drawer-title {
  margin: 0;
  font-family: var(--cms-font-display);
  font-size: 1.18rem;
  font-weight: 500;
  line-height: 1.25;
  letter-spacing: -0.015em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pru-drawer-sub {
  margin: 0.2rem 0 0;
  font-size: 11.5px;
  color: var(--cms-muted);
  font-family: var(--cms-mono);
}

/* Prunelle underline tabs */
.pru-tabs {
  display: flex;
  gap: 1.35rem;
  padding: 0 1.2rem;
  border-bottom: 1px solid var(--cms-line-strong);
}

.pru-tab {
  min-height: 36px;
  padding: 8px 0;
  margin-bottom: -1px;
  border: 0;
  background: transparent;
  color: var(--cms-muted);
  font: 500 13px/1.3 var(--cms-font);
  cursor: pointer;
  transition: color 140ms ease;
}

.pru-tab:hover {
  color: var(--cms-ink);
}

.pru-tab[aria-selected="true"] {
  color: var(--cms-ink);
  box-shadow: inset 0 -2px 0 var(--cms-accent);
}

.pru-drawer-body {
  flex: 1;
  overflow-y: auto;
  padding: 1rem 1.2rem 1.25rem;
  display: flex;
  flex-direction: column;
  gap: 0.95rem;
}

/* Notices: a 2px rule in tone above text */
.pru-notice {
  padding: 0.55rem 0 0.15rem;
  border-top: 2px solid var(--cms-line-strong);
  font-size: 12.5px;
  color: var(--cms-subtext);
}

.pru-notice[data-tone="error"] {
  border-top-color: var(--cms-danger);
  color: var(--cms-danger);
}

.pru-notice[data-tone="success"] {
  border-top-color: var(--cms-ok);
  color: var(--cms-ok);
}

.pru-field {
  display: flex;
  flex-direction: column;
  gap: 0.28rem;
}

.pru-field-grow {
  flex: 1;
}

.pru-err-list {
  margin: 0.35rem 0 0;
  padding-left: 1.1rem;
}

.pru-field label {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--cms-ink);
}

.pru-req {
  color: var(--cms-accent);
  margin-left: 0.18rem;
}

.pru-input,
.pru-select,
.pru-textarea {
  width: 100%;
  min-height: 34px;
  padding: 0.4rem 10px;
  border-radius: var(--cms-radius);
  border: 1px solid var(--cms-line-strong);
  background: var(--cms-surface);
  color: var(--cms-ink);
  font: 400 13.5px/1.4 var(--cms-font);
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

.pru-input:hover,
.pru-select:hover,
.pru-textarea:hover {
  border-color: var(--cms-ink);
}

.pru-input:focus,
.pru-select:focus,
.pru-textarea:focus {
  outline: none;
  border-color: var(--cms-accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--cms-accent) 22%, transparent);
}

.pru-textarea {
  min-height: 5.5rem;
  resize: vertical;
}

.pru-md-textarea {
  flex: 1;
  min-height: 22rem;
  font-family: var(--cms-mono);
  font-size: 12.5px;
  line-height: 1.6;
}

[aria-invalid="true"] {
  border-color: var(--cms-danger) !important;
}

.pru-hint {
  margin: 0;
  font-size: 11.5px;
  color: var(--cms-muted);
}

.pru-err {
  margin: 0;
  font-size: 12px;
  font-weight: 500;
  color: var(--cms-danger);
}

.pru-switch {
  display: inline-flex;
  align-items: center;
  gap: 0.6rem;
  min-height: 30px;
  cursor: pointer;
  font-weight: 500;
  font-size: 13px;
}

.pru-switch input[type="checkbox"] {
  width: 1rem;
  height: 1rem;
  accent-color: var(--cms-accent);
}

.pru-fieldset {
  margin: 0;
  padding: 0.85rem 0 0.25rem;
  border: 0;
  border-top: 1px solid var(--cms-ink);
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}

.pru-fieldset > legend {
  font-family: var(--cms-font-display);
  font-size: 0.95rem;
  font-weight: 500;
  padding: 0 0.4rem 0 0;
  color: var(--cms-ink);
}

.pru-row-card {
  padding: 0.7rem 0.8rem;
  border-radius: var(--cms-radius);
  border: 1px solid var(--cms-line);
  background: var(--cms-surface);
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
}

.pru-row-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
  padding-bottom: 0.35rem;
  border-bottom: 1px solid var(--cms-line);
}

.pru-row-btns {
  display: flex;
  gap: 0.3rem;
}

.pru-drawer-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.75rem 1.2rem;
  border-top: 1px solid var(--cms-line);
  background: var(--cms-surface);
}

.pru-foot-actions {
  display: flex;
  align-items: center;
  gap: 0.45rem;
}

/* Inverted ink/paper toast matching Prunelle grammar */
.pru-toast {
  position: fixed;
  right: 1rem;
  bottom: 4.35rem;
  z-index: 5;
  pointer-events: auto;
  padding: 0.55rem 0.95rem;
  border-radius: var(--cms-radius);
  background: var(--cms-ink);
  color: var(--cms-paper);
  box-shadow: inset 3px 0 0 var(--cms-ok-inv), var(--cms-shadow);
  font-size: 12.5px;
  font-weight: 500;
}

.pru-toast[data-drawer-open="true"] {
  right: calc(min(440px, 100vw) + 1rem);
}

.pru-toast[data-tone="error"] {
  box-shadow: inset 3px 0 0 var(--cms-danger-inv), var(--cms-shadow);
}

@media (max-width: 640px) {
  .pru-bar[data-drawer-open="true"] {
    display: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    transition: none !important;
  }
}
`
