// Self-contained RGAA-accessible stylesheet (scoped under [data-pru-cms]) and progressive enhancement script.
// Served only on CMS routes so public pages ship 0 B of CMS CSS or JS.

export const CMS_CSS = `/* @prunellejs/cms — fixed self-contained RGAA-accessible dev UI */
[data-pru-cms] {
  color-scheme: light dark;
  --cms-bg: light-dark(#f8fafc, #0b1120);
  --cms-surface: light-dark(#ffffff, #111827);
  --cms-surface-alt: light-dark(#f1f5f9, #1e293b);
  --cms-text: light-dark(#0f172a, #f8fafc);
  --cms-muted: light-dark(#475569, #cbd5e1);
  --cms-border: light-dark(#cbd5e1, #334155);
  --cms-accent: light-dark(#1d4ed8, #3b82f6);
  --cms-accent-hover: light-dark(#1e40af, #2563eb);
  --cms-accent-fg: #ffffff;
  --cms-danger: light-dark(#b91c1c, #f87171);
  --cms-danger-bg: light-dark(#fef2f2, #3b1115);
  --cms-danger-border: light-dark(#fca5a5, #991b1b);
  --cms-ok: light-dark(#166534, #4ade80);
  --cms-ok-bg: light-dark(#f0fdf4, #0d2b1a);
  --cms-ok-border: light-dark(#86efac, #166534);
  --cms-focus: light-dark(#1d4ed8, #93c5fd);
  --cms-radius: 0.5rem;
  --cms-font: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  --cms-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

[data-pru-cms], [data-pru-cms] *, [data-pru-cms] *::before, [data-pru-cms] *::after {
  box-sizing: border-box;
}

[data-pru-cms] body {
  margin: 0;
  font-family: var(--cms-font);
  font-size: 1rem;
  line-height: 1.5;
  background: var(--cms-bg);
  color: var(--cms-text);
  min-height: 100vh;
}

[data-pru-cms] .cms-skip {
  position: absolute;
  left: -9999px;
  top: 0;
  background: var(--cms-accent);
  color: var(--cms-accent-fg);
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
  color: var(--cms-accent);
  text-underline-offset: 2px;
}

[data-pru-cms] header.cms-header {
  background: var(--cms-surface);
  border-bottom: 1px solid var(--cms-border);
  padding: 0.85rem 1.5rem;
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
  font-weight: 700;
  font-size: 1.05rem;
  color: var(--cms-text);
  text-decoration: none;
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
}

[data-pru-cms] .cms-nav {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.75rem;
  font-size: 0.92rem;
}

[data-pru-cms] main.cms-main {
  max-width: 72rem;
  margin: 0 auto;
  padding: 1.5rem 1.5rem 3rem;
}

[data-pru-cms] .cms-page-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: 1.25rem;
}

[data-pru-cms] h1 {
  margin: 0;
  font-size: 1.6rem;
  line-height: 1.25;
}

[data-pru-cms] h2 {
  margin: 0 0 0.75rem;
  font-size: 1.15rem;
}

[data-pru-cms] .cms-muted {
  color: var(--cms-muted);
  font-size: 0.9rem;
  margin: 0;
}

[data-pru-cms] [data-ui="card"] {
  display: block;
  background: var(--cms-surface);
  border: 1px solid var(--cms-border);
  border-radius: var(--cms-radius);
  padding: 1.25rem;
}

[data-pru-cms] .cms-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(17rem, 1fr));
  gap: 1rem;
}

[data-pru-cms] .cms-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin-bottom: 0.5rem;
}

[data-pru-cms] .cms-card-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-top: 1rem;
}

[data-pru-cms] [data-ui="badge"] {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0.15rem 0.55rem;
  font-size: 0.78rem;
  font-weight: 600;
  border-radius: 999px;
  background: var(--cms-surface-alt);
  border: 1px solid var(--cms-border);
  color: var(--cms-text);
}

[data-pru-cms] [data-ui="button"] {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.4rem;
  min-height: 2.35rem;
  padding: 0.45rem 0.95rem;
  border-radius: var(--cms-radius);
  border: 1px solid var(--cms-border);
  background: var(--cms-surface);
  color: var(--cms-text);
  font: inherit;
  font-size: 0.92rem;
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
}
[data-pru-cms] [data-ui="button"]:hover {
  background: var(--cms-surface-alt);
}
[data-pru-cms] [data-ui="button"][data-variant="primary"] {
  background: var(--cms-accent);
  border-color: var(--cms-accent);
  color: var(--cms-accent-fg);
}
[data-pru-cms] [data-ui="button"][data-variant="primary"]:hover {
  background: var(--cms-accent-hover);
  border-color: var(--cms-accent-hover);
}
[data-pru-cms] [data-ui="button"][data-variant="danger"] {
  color: var(--cms-danger);
  border-color: var(--cms-danger-border);
  background: var(--cms-danger-bg);
}
[data-pru-cms] [data-ui="button"][data-size="sm"] {
  min-height: 1.9rem;
  padding: 0.2rem 0.6rem;
  font-size: 0.84rem;
}
[data-pru-cms] [data-ui="button"]:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

[data-pru-cms] [data-ui="notice"] {
  display: block;
  padding: 0.85rem 1rem;
  border-radius: var(--cms-radius);
  border: 1px solid var(--cms-border);
  background: var(--cms-surface-alt);
  margin-bottom: 1.25rem;
}
[data-pru-cms] [data-ui="notice"][data-tone="error"] {
  background: var(--cms-danger-bg);
  border-color: var(--cms-danger-border);
  color: var(--cms-danger);
}
[data-pru-cms] [data-ui="notice"][data-tone="success"] {
  background: var(--cms-ok-bg);
  border-color: var(--cms-ok-border);
  color: var(--cms-ok);
}
[data-pru-cms] [data-ui="notice"] ul {
  margin: 0.5rem 0 0;
  padding-left: 1.25rem;
}

[data-pru-cms] .cms-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  margin-bottom: 1rem;
}

[data-pru-cms] .cms-search {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}

[data-pru-cms] .cms-locales {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.4rem;
}

[data-pru-cms] .cms-table {
  width: 100%;
  border-collapse: collapse;
  background: var(--cms-surface);
  border: 1px solid var(--cms-border);
  border-radius: var(--cms-radius);
  overflow: hidden;
}
[data-pru-cms] .cms-table th,
[data-pru-cms] .cms-table td {
  text-align: left;
  padding: 0.75rem 1rem;
  border-bottom: 1px solid var(--cms-border);
}
[data-pru-cms] .cms-table th {
  background: var(--cms-surface-alt);
  font-size: 0.85rem;
  font-weight: 700;
}
[data-pru-cms] .cms-table tr:last-child td {
  border-bottom: 0;
}
[data-pru-cms] code {
  font-family: var(--cms-mono);
  font-size: 0.88em;
}

[data-pru-cms] .cms-form {
  display: flex;
  flex-direction: column;
  gap: 1.25rem;
}

[data-pru-cms] [data-ui="field"] {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}
[data-pru-cms] [data-ui="field"] label {
  font-weight: 600;
  font-size: 0.92rem;
}
[data-pru-cms] .cms-req {
  color: var(--cms-danger);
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
  min-height: 2.4rem;
  padding: 0.5rem 0.7rem;
  border: 1px solid var(--cms-border);
  border-radius: var(--cms-radius);
  background: var(--cms-surface);
  color: var(--cms-text);
  font: inherit;
}
[data-pru-cms] textarea {
  min-height: 7rem;
  resize: vertical;
}
[data-pru-cms] textarea.cms-md-input {
  min-height: 18rem;
  font-family: var(--cms-mono);
  font-size: 0.92rem;
}
[data-pru-cms] [aria-invalid="true"] {
  border-color: var(--cms-danger);
}
[data-pru-cms] .cms-hint {
  margin: 0;
  font-size: 0.84rem;
  color: var(--cms-muted);
}
[data-pru-cms] .cms-error {
  margin: 0;
  font-size: 0.85rem;
  font-weight: 600;
  color: var(--cms-danger);
}

[data-pru-cms] [data-ui="switch"] {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 0.6rem;
  min-height: 2.35rem;
  cursor: pointer;
  user-select: none;
  font-weight: 600;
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
  width: 2.4rem;
  height: 1.35rem;
  border-radius: 999px;
  background: var(--cms-border);
  flex-shrink: 0;
  transition: background 140ms ease;
}
[data-pru-cms] [data-ui="switch"] [data-part="track"]::after {
  content: '';
  position: absolute;
  top: 2px;
  left: 2px;
  width: calc(1.35rem - 4px);
  height: calc(1.35rem - 4px);
  border-radius: 50%;
  background: #ffffff;
  transition: transform 140ms ease;
}
[data-pru-cms] [data-ui="switch"] input:checked + [data-part="track"] {
  background: var(--cms-accent);
}
[data-pru-cms] [data-ui="switch"] input:checked + [data-part="track"]::after {
  transform: translateX(1.05rem);
}
[data-pru-cms] [data-ui="switch"] input:focus-visible + [data-part="track"] {
  outline: 2px solid var(--cms-focus);
  outline-offset: 2px;
}

[data-pru-cms] fieldset.cms-fieldset {
  border: 1px solid var(--cms-border);
  border-radius: var(--cms-radius);
  padding: 1rem;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 0.9rem;
  background: var(--cms-surface);
}
[data-pru-cms] fieldset.cms-fieldset > legend {
  font-weight: 700;
  padding: 0 0.4rem;
}

[data-pru-cms] .cms-row {
  border: 1px solid var(--cms-border);
  border-radius: var(--cms-radius);
  padding: 0.9rem;
  background: var(--cms-surface-alt);
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}
[data-pru-cms] .cms-row-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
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
  border-radius: var(--cms-radius);
  padding: 1rem;
  background: var(--cms-surface);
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
  padding-top: 0.5rem;
}

@media (prefers-reduced-motion: reduce) {
  [data-pru-cms] *, [data-pru-cms] *::before, [data-pru-cms] *::after {
    transition: none !important;
  }
}
`

export const CMS_JS = `(() => {
  const editors = document.querySelectorAll('[data-cms-md-editor]');
  for (const editor of editors) {
    const previewUrl = editor.getAttribute('data-preview-url');
    const toggle = editor.querySelector('[data-cms-md-toggle]');
    const textarea = editor.querySelector('textarea[name="__body"]');
    const split = editor.querySelector('.cms-md-split');
    const pane = editor.querySelector('[data-cms-md-preview]');
    if (!previewUrl || !toggle || !textarea || !split || !pane) continue;

    toggle.hidden = false;
    let timer = null;
    let seq = 0;

    const refresh = async () => {
      if (pane.hidden) return;
      const ticket = ++seq;
      try {
        const res = await fetch(previewUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'accept': 'text/html' },
          body: JSON.stringify({ markdown: textarea.value }),
        });
        if (!res.ok || ticket !== seq) return;
        const html = await res.text();
        pane.innerHTML = html || '<p class="cms-muted">Nothing to preview yet.</p>';
      } catch (_err) {
        if (ticket === seq) pane.textContent = 'Preview unavailable.';
      }
    };

    toggle.addEventListener('click', () => {
      const nextOpen = pane.hidden;
      pane.hidden = !nextOpen;
      split.setAttribute('data-preview-open', nextOpen ? 'true' : 'false');
      toggle.setAttribute('aria-pressed', nextOpen ? 'true' : 'false');
      toggle.textContent = nextOpen ? 'Hide preview' : 'Live preview';
      if (nextOpen) void refresh();
    });

    textarea.addEventListener('input', () => {
      if (pane.hidden) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => void refresh(), 180);
    });
  }

  const reindexGroup = (group) => {
    const path = group.getAttribute('data-cms-rows');
    if (!path) return;
    const rows = Array.from(group.querySelectorAll(':scope > [data-cms-row]'));
    const countInput = group.querySelector('input[type="hidden"][name="__rows:' + path + '"]');
    if (countInput) countInput.value = String(rows.length);
    const escPath = path.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&');
    const nameRe = new RegExp('^' + escPath + '\\\\[\\\\d+\\\\]');
    rows.forEach((row, idx) => {
      const title = row.querySelector('[data-cms-row-title]');
      if (title) title.textContent = 'Row ' + (idx + 1);
      for (const el of row.querySelectorAll('[name]')) {
        const name = el.getAttribute('name');
        if (name && nameRe.test(name)) {
          el.setAttribute('name', name.replace(nameRe, path + '[' + idx + ']'));
        }
      }
      for (const btn of row.querySelectorAll('button[name="__cms_action"]')) {
        const val = btn.getAttribute('value') || '';
        const parts = val.split(':');
        if (parts.length === 3 && parts[1] === path) {
          btn.setAttribute('value', parts[0] + ':' + path + ':' + idx);
        }
      }
      const upBtn = row.querySelector('[data-cms-row-move="up"]');
      const downBtn = row.querySelector('[data-cms-row-move="down"]');
      if (upBtn) upBtn.disabled = idx === 0;
      if (downBtn) downBtn.disabled = idx === rows.length - 1;
    });
  };

  document.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const btn = target.closest('[data-cms-row-move]');
    if (!btn) return;
    const row = btn.closest('[data-cms-row]');
    const group = row && row.parentElement && row.parentElement.closest('[data-cms-rows]');
    if (!row || !group) return;
    const dir = btn.getAttribute('data-cms-row-move');
    if (dir === 'up' && row.previousElementSibling && row.previousElementSibling.hasAttribute('data-cms-row')) {
      event.preventDefault();
      group.insertBefore(row, row.previousElementSibling);
      reindexGroup(group);
    } else if (dir === 'down' && row.nextElementSibling && row.nextElementSibling.hasAttribute('data-cms-row')) {
      event.preventDefault();
      group.insertBefore(row.nextElementSibling, row);
      reindexGroup(group);
    }
  });
})();
`
