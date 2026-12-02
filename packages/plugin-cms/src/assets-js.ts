// Progressive enhancement script for full-page @prunellejs/cms admin routes (live Markdown preview + row reordering).

import { TRUSTED_HTML_JS } from './trusted-js'

export const CMS_JS = `(() => {
${TRUSTED_HTML_JS}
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
        pane.innerHTML = trustedHtml.createHTML(html || '<p class="cms-muted">Nothing to preview yet.</p>');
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
