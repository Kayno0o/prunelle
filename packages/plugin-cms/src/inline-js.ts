// Self-contained Shadow DOM in-page CMS overlay script for @prunellejs/cms (dev-only).
// Supports floating toolbar, Edit-on-Page highlights, direct inline text editing,
// live-linked Markdown body preview via HTML comment anchors, and docked schema drawer.

import { INLINE_DOM_JS } from './inline-dom-js'
import { INLINE_FORM_JS } from './inline-form-js'
import { TRUSTED_HTML_JS } from './trusted-js'

export const INLINE_CMS_JS = `(() => {
  const meta = document.querySelector('meta[name="pru-cms-config"]');
  if (!meta) return;
  let config;
  try {
    config = JSON.parse(meta.getAttribute('content') || '');
  } catch (_err) {
    return;
  }
  if (!config || !config.basePath || !Array.isArray(config.entries) || config.entries.length === 0) return;

  const BASE = config.basePath;
  const ENTRIES = config.entries;
  const STORAGE_KEY = 'pru-cms-inline-state';
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'PRU-CMS-OVERLAY']);

${TRUSTED_HTML_JS}
${INLINE_FORM_JS}
${INLINE_DOM_JS}

  function loadSessionState() {
    try {
      const raw = sessionStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.path !== location.pathname) return null;
      return parsed;
    } catch (_err) {
      return null;
    }
  }

  function saveSessionState(extra) {
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify({
        path: location.pathname,
        open: state.drawerOpen,
        editMode: state.editMode,
        tab: state.tab,
        entryKey: entryId(state.activeRef),
        ...(extra || {}),
      }));
    } catch (_err) {
      // Ignore storage restrictions
    }
  }

  // Mount Shadow DOM host
  const host = document.createElement('pru-cms-overlay');
  host.setAttribute('data-pru-cms-inline', 'true');
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.appendChild(el('link', { rel: 'stylesheet', href: BASE + '/_assets/inline.css' }));

  const hlLayer = el('div', { class: 'pru-hl-layer', hidden: true });
  const inlineBar = el('div', { class: 'pru-inline-bar', hidden: true, role: 'dialog', 'aria-label': 'Inline field editor' });
  const bar = el('div', { class: 'pru-bar', role: 'region', 'aria-label': 'Prunelle CMS toolbar' });
  const drawer = el('aside', { class: 'pru-drawer', hidden: true, role: 'dialog', 'aria-label': 'In-page CMS editor' });
  const toast = el('div', { class: 'pru-toast', hidden: true, role: 'status', 'aria-live': 'polite' });
  shadow.append(hlLayer, inlineBar, bar, drawer, toast);
  document.body.appendChild(host);

  const restored = loadSessionState();
  const initialRef = (restored && ENTRIES.find(e => entryId(e) === restored.entryKey)) || ENTRIES[0];

  const state = {
    activeRef: initialRef,
    entry: null,
    draftData: {},
    draftYaml: '',
    draftBody: '',
    dirty: false,
    saving: false,
    errors: {},
    editMode: Boolean(restored && restored.editMode),
    drawerOpen: Boolean(restored && restored.open),
    tab: restored && restored.tab === 'markdown' ? 'markdown' : 'fields',
    bodyAnchors: findBodyAnchors(),
    originalBodyHtml: new Map(),
    fieldTargets: [],
    activeInline: null,
  };

  for (const a of state.bodyAnchors) {
    state.originalBodyHtml.set(a, captureAnchorHtml(a));
  }

  const prevDocPaddingRight = document.documentElement.style.paddingRight;
  function syncPageDockOffset() {
    const docked = state.drawerOpen && window.innerWidth >= 900;
    document.documentElement.style.paddingRight = docked ? '440px' : prevDocPaddingRight;
    toast.setAttribute('data-drawer-open', state.drawerOpen ? 'true' : 'false');
  }

  let toastTimer = null;
  function showToast(msg, tone) {
    toast.textContent = msg;
    toast.setAttribute('data-drawer-open', state.drawerOpen ? 'true' : 'false');
    if (tone === 'error') toast.setAttribute('data-tone', 'error');
    else toast.removeAttribute('data-tone');
    toast.hidden = false;
    if (toastTimer !== null) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, 3200);
  }

  function matchingBodyAnchors() {
    const r = state.activeRef;
    return state.bodyAnchors.filter(a =>
      a.collection === r.collection && a.slug === r.slug && (a.locale || '') === (r.locale || ''),
    );
  }

  let previewTimer = null;
  let previewSeq = 0;
  async function syncLiveBodyPreview(markdown) {
    const anchors = matchingBodyAnchors();
    if (anchors.length === 0) return;
    const ticket = ++previewSeq;
    try {
      const res = await fetch(BASE + '/_preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'accept': 'text/html' },
        body: JSON.stringify({ markdown }),
      });
      if (!res.ok || ticket !== previewSeq) return;
      const html = await res.text();
      for (const a of anchors) replaceAnchorHtml(a, html);
      if (state.editMode) scheduleHighlights();
    } catch (_err) {
      // Ignore transient preview failures
    }
  }

  function scheduleBodyPreview(markdown) {
    if (previewTimer !== null) clearTimeout(previewTimer);
    previewTimer = setTimeout(() => void syncLiveBodyPreview(markdown), 160);
  }

  function setDirty(next) {
    state.dirty = next;
    renderToolbar();
    renderDrawerFooter();
  }

  async function fetchActiveEntry() {
    const r = state.activeRef;
    const qs = new URLSearchParams({ collection: r.collection, slug: r.slug });
    if (r.locale) qs.set('locale', r.locale);
    const res = await fetch(BASE + '/_entry?' + qs.toString(), { headers: { accept: 'application/json' } });
    if (!res.ok) {
      showToast('Failed to load entry (' + res.status + ')', 'error');
      return;
    }
    const payload = await res.json();
    state.entry = payload;
    state.draftData = cloneVal(payload.data || {});
    state.draftYaml = payload.rawFrontmatterYaml || '';
    state.draftBody = payload.body || '';
    state.dirty = false;
    state.errors = {};
    state.fieldTargets = findMatchingFieldTargets(payload, state.draftData, state.bodyAnchors);
    renderToolbar();
    renderDrawer();
    renderHighlights();
  }

  async function persistInline(bodyPayload, options) {
    if (state.saving) return false;
    state.saving = true;
    renderDrawerFooter();
    try {
      const res = await fetch(BASE + '/_inline', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'accept': 'application/json' },
        body: JSON.stringify(bodyPayload),
      });
      const json = await res.json().catch(() => ({ ok: false, error: 'Invalid server response' }));
      if (!res.ok) {
        state.errors = json.errors || { '': json.error || 'Save failed (' + res.status + ')' };
        if (options && options.onError) options.onError(state.errors);
        else renderDrawer();
        showToast('Fix validation errors before saving.', 'error');
        return false;
      }
      state.errors = {};
      if (state.entry) {
        state.entry.data = cloneVal(json.data || state.draftData);
        state.entry.body = typeof json.body === 'string' ? json.body : state.draftBody;
        if (typeof json.rawFrontmatterYaml === 'string') {
          state.entry.rawFrontmatterYaml = json.rawFrontmatterYaml;
          state.draftYaml = json.rawFrontmatterYaml;
        }
      }
      state.draftData = cloneVal(json.data || state.draftData);
      if (typeof json.body === 'string') state.draftBody = json.body;
      for (const t of state.fieldTargets) {
        const latest = getNestedValue(state.draftData, t.path);
        if (typeof latest === 'string') t.originalText = latest;
      }
      if (typeof json.previewHtml === 'string') {
        for (const a of matchingBodyAnchors()) {
          replaceAnchorHtml(a, json.previewHtml);
          state.originalBodyHtml.set(a, json.previewHtml);
        }
      }
      state.dirty = false;
      saveSessionState({ justSaved: Date.now() });
      renderToolbar();
      renderDrawer();
      renderHighlights();
      showToast('Saved to working tree.', 'success');
      return true;
    } catch (_err) {
      showToast('Network error while saving.', 'error');
      return false;
    } finally {
      state.saving = false;
      renderDrawerFooter();
    }
  }

  function closeInlineEditor(revert) {
    const active = state.activeInline;
    if (!active) return;
    active.el.contentEditable = active.prevEditable;
    active.el.style.outline = active.prevOutline;
    active.el.style.outlineOffset = active.prevOutlineOffset;
    active.el.style.borderRadius = active.prevRadius;
    active.el.removeAttribute('data-pru-cms-editing');
    active.el.removeEventListener('keydown', active.onKeyDown);
    active.el.removeEventListener('input', active.onInput);
    if (revert) {
      active.el.textContent = active.beforeText;
      setNestedValue(state.draftData, active.target.path, active.beforeText);
    }
    state.activeInline = null;
    inlineBar.hidden = true;
    inlineBar.textContent = '';
    if (state.editMode) renderHighlights();
  }

  function positionInlineBar(targetEl) {
    const rect = targetEl.getBoundingClientRect();
    const top = rect.bottom + 10 + 72 < window.innerHeight ? rect.bottom + 10 : Math.max(8, rect.top - 78);
    const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - 360));
    inlineBar.style.top = top + 'px';
    inlineBar.style.left = left + 'px';
  }

  function openInlineFieldEditor(target) {
    if (state.activeInline) closeInlineEditor(true);
    const targetEl = target.el;
    const beforeText = targetEl.textContent || '';
    const prevEditable = targetEl.contentEditable;
    const prevOutline = targetEl.style.outline;
    const prevOutlineOffset = targetEl.style.outlineOffset;
    const prevRadius = targetEl.style.borderRadius;
    try {
      targetEl.contentEditable = 'plaintext-only';
    } catch (_err) {
      targetEl.contentEditable = 'true';
    }
    if (targetEl.contentEditable !== 'plaintext-only' && targetEl.contentEditable !== 'true') {
      targetEl.contentEditable = 'true';
    }
    const accent = getComputedStyle(host).getPropertyValue('--cms-accent').trim() || '#7a3667';
    targetEl.style.outline = '2px solid ' + accent;
    targetEl.style.outlineOffset = '4px';
    targetEl.style.borderRadius = '2px';
    targetEl.setAttribute('data-pru-cms-editing', 'true');
    targetEl.focus();

    const errSlot = el('p', { class: 'pru-err', role: 'alert', hidden: true });
    const saveField = async () => {
      const nextText = (targetEl.textContent || '').trim();
      const ok = await persistInline({
        collection: state.activeRef.collection,
        slug: state.activeRef.slug,
        locale: state.activeRef.locale,
        patch: { [target.path]: nextText },
      }, {
        onError(errs) {
          const msg = errs[target.path] || Object.values(errs)[0] || 'Validation failed.';
          errSlot.textContent = msg;
          errSlot.hidden = false;
          targetEl.focus();
        },
      });
      if (ok) {
        target.originalText = nextText;
        closeInlineEditor(false);
      }
    };

    const onInput = () => {
      errSlot.hidden = true;
      setNestedValue(state.draftData, target.path, targetEl.textContent || '');
      positionInlineBar(targetEl);
    };

    const onKeyDown = (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        closeInlineEditor(true);
      } else if ((ev.key === 'Enter' && !target.multiline) || ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's')) {
        ev.preventDefault();
        void saveField();
      }
    };

    targetEl.addEventListener('input', onInput);
    targetEl.addEventListener('keydown', onKeyDown);
    state.activeInline = { target, el: targetEl, beforeText, prevEditable, prevOutline, prevOutlineOffset, prevRadius, onKeyDown, onInput };

    inlineBar.textContent = '';
    const row = el('div', { class: 'pru-inline-bar-row' });
    row.appendChild(el('span', { class: 'pru-inline-label' }, 'Editing ' + target.label));
    const actions = el('div', { class: 'pru-inline-actions' });
    const cancelBtn = el('button', { type: 'button', class: 'pru-btn pru-btn-sm' }, 'Cancel');
    cancelBtn.addEventListener('click', () => closeInlineEditor(true));
    const saveBtn = el('button', { type: 'button', class: 'pru-btn pru-btn-sm pru-btn-primary' }, 'Save');
    saveBtn.addEventListener('click', () => void saveField());
    actions.append(cancelBtn, saveBtn);
    row.appendChild(actions);
    inlineBar.append(row, errSlot);
    inlineBar.hidden = false;
    positionInlineBar(targetEl);
    hlLayer.hidden = true;
  }

  let hlFrame = 0;
  function scheduleHighlights() {
    if (hlFrame !== 0) return;
    hlFrame = requestAnimationFrame(() => {
      hlFrame = 0;
      renderHighlights();
    });
  }

  function renderHighlights() {
    hlLayer.textContent = '';
    if (!state.editMode || state.activeInline || !state.entry) {
      hlLayer.hidden = true;
      return;
    }
    hlLayer.hidden = false;

    for (const target of state.fieldTargets) {
      const r = target.el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      if (r.bottom < 0 || r.top > window.innerHeight) continue;
      const box = el('button', {
        type: 'button',
        class: 'pru-hl-box',
        'aria-label': 'Edit ' + target.label + ' inline',
      });
      box.style.top = (r.top - 4) + 'px';
      box.style.left = (r.left - 4) + 'px';
      box.style.width = (r.width + 8) + 'px';
      box.style.height = (r.height + 8) + 'px';
      box.appendChild(el('span', { class: 'pru-hl-tag' }, target.label));
      box.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openInlineFieldEditor(target);
      });
      hlLayer.appendChild(box);
    }

    for (const anchor of matchingBodyAnchors()) {
      const r = measureAnchorRect(anchor);
      if (!r || r.top + r.height < 0 || r.top > window.innerHeight) continue;
      const box = el('button', {
        type: 'button',
        class: 'pru-hl-box',
        'aria-label': 'Edit Markdown body in drawer',
      });
      box.style.top = (r.top - 4) + 'px';
      box.style.left = (r.left - 4) + 'px';
      box.style.width = (r.width + 8) + 'px';
      box.style.height = (r.height + 8) + 'px';
      box.appendChild(el('span', { class: 'pru-hl-tag' }, 'Markdown body'));
      box.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        state.drawerOpen = true;
        state.tab = 'markdown';
        saveSessionState();
        renderToolbar();
        renderDrawer();
        const ta = drawer.querySelector('textarea.pru-md-textarea');
        if (ta) ta.focus();
      });
      hlLayer.appendChild(box);
    }
  }

  function renderToolbar() {
    bar.textContent = '';
    bar.setAttribute('data-drawer-open', state.drawerOpen ? 'true' : 'false');

    const brand = el('span', { class: 'pru-brand' });
    const eye = el('span', { class: 'pru-eye', 'aria-hidden': 'true' });
    eye.appendChild(el('i'));
    brand.append(eye, el('span', null, 'CMS'));
    if (state.dirty) {
      brand.appendChild(el('span', { class: 'pru-dot', 'data-dirty': 'true', 'aria-label': 'Unsaved changes' }));
    }
    bar.appendChild(brand);

    if (ENTRIES.length > 1) {
      const sel = el('select', { class: 'pru-entry-select', 'aria-label': 'Active content entry' });
      const activeKey = entryId(state.activeRef);
      for (const ref of ENTRIES) {
        const key = entryId(ref);
        const label = ref.collection + '/' + ref.slug + (ref.locale ? ' (' + ref.locale + ')' : '');
        const opt = el('option', { value: key }, label);
        opt.selected = key === activeKey;
        sel.appendChild(opt);
      }
      sel.addEventListener('change', () => {
        const next = ENTRIES.find(e => entryId(e) === sel.value);
        if (!next) return;
        closeInlineEditor(true);
        state.activeRef = next;
        saveSessionState();
        void fetchActiveEntry();
      });
      bar.appendChild(sel);
    } else {
      const r = state.activeRef;
      const badgeLabel = r.collection + '/' + r.slug + (r.locale ? ' (' + r.locale + ')' : '');
      bar.appendChild(el('span', { class: 'pru-entry-badge' }, badgeLabel));
    }

    const editBtn = el('button', {
      type: 'button',
      class: 'pru-btn',
      'aria-pressed': state.editMode ? 'true' : 'false',
    }, state.editMode ? 'Editing on page' : 'Edit on page');
    editBtn.addEventListener('click', () => {
      if (state.activeInline) closeInlineEditor(true);
      state.editMode = !state.editMode;
      saveSessionState();
      renderToolbar();
      renderHighlights();
    });

    const drawerBtn = el('button', {
      type: 'button',
      class: 'pru-btn',
      'aria-pressed': state.drawerOpen ? 'true' : 'false',
    }, state.drawerOpen ? 'Hide panel' : 'Fields & Markdown');
    drawerBtn.addEventListener('click', () => {
      state.drawerOpen = !state.drawerOpen;
      saveSessionState();
      renderToolbar();
      renderDrawer();
    });

    bar.append(editBtn, drawerBtn);

    if (state.entry && state.entry.editUrl) {
      bar.appendChild(el('a', {
        class: 'pru-btn pru-btn-ghost',
        href: state.entry.editUrl,
        title: 'Open full-page CMS editor',
      }, 'Full CMS'));
    }
  }

  const drawerCtrl = createDrawerController({
    drawer,
    state,
    saveSessionState,
    renderToolbar,
    renderHighlights,
    scheduleHighlights,
    matchingBodyAnchors,
    replaceAnchorHtml,
    scheduleBodyPreview,
    setDirty,
    persistInline,
  });
  const renderDrawer = () => {
    syncPageDockOffset();
    drawerCtrl.render();
  };
  const renderDrawerFooter = () => drawerCtrl.renderFooter();
  const saveDrawer = () => drawerCtrl.save();

  window.addEventListener('scroll', () => {
    if (state.editMode) scheduleHighlights();
    if (state.activeInline) positionInlineBar(state.activeInline.el);
  }, { passive: true });
  window.addEventListener('resize', () => {
    syncPageDockOffset();
    if (state.editMode) scheduleHighlights();
    if (state.activeInline) positionInlineBar(state.activeInline.el);
  }, { passive: true });

  document.addEventListener('keydown', (ev) => {
    if (ev.altKey && ev.shiftKey && ev.key.toLowerCase() === 'e') {
      ev.preventDefault();
      if (state.activeInline) closeInlineEditor(true);
      state.editMode = !state.editMode;
      saveSessionState();
      renderToolbar();
      renderHighlights();
      return;
    }
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's' && (state.drawerOpen || state.dirty)) {
      ev.preventDefault();
      if (state.dirty) void saveDrawer();
      return;
    }
    if (ev.key === 'Escape') {
      if (state.activeInline) {
        closeInlineEditor(true);
      } else if (state.drawerOpen) {
        state.drawerOpen = false;
        saveSessionState();
        renderToolbar();
        renderDrawer();
      } else if (state.editMode) {
        state.editMode = false;
        saveSessionState();
        renderToolbar();
        renderHighlights();
      }
    }
  });

  renderToolbar();
  void fetchActiveEntry().then(() => {
    if (restored && typeof restored.justSaved === 'number' && Date.now() - restored.justSaved < 8000) {
      showToast('Saved to working tree.', 'success');
      saveSessionState({ justSaved: undefined });
    }
  });
})();
`
