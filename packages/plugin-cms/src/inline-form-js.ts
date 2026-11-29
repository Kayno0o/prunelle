// Client-side schema-driven form builder fragment for @prunellejs/cms in-page slide-over drawer.
// Uses DOM APIs (createElement / textContent) exclusively so user content is never interpolated into innerHTML.

export const INLINE_FORM_JS = `
  function el(tag, attrs, text) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (v === true) node.setAttribute(k, '');
        else node.setAttribute(k, String(v));
      }
    }
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function cloneVal(val) {
    if (val === null || val === undefined || typeof val !== 'object') return val;
    if (Array.isArray(val)) return val.map(cloneVal);
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = cloneVal(v);
    return out;
  }

  function formatTagsValue(value) {
    if (!Array.isArray(value)) return String(value);
    return value.map((item) => {
      const str = String(item);
      return /[,\\"\\r\\n]|^\\s|\\s$/.test(str) ? '"' + str.replaceAll('"', '""') + '"' : str;
    }).join(', ');
  }

  function parseTagsValue(raw) {
    const tags = [];
    let i = 0;
    while (i < raw.length) {
      while (i < raw.length && ' \\t,\\r\\n'.includes(raw[i])) i++;
      if (i >= raw.length) break;
      if (raw[i] === '"') {
        i++;
        let val = '';
        while (i < raw.length) {
          if (raw[i] === '"') {
            if (raw[i + 1] === '"') { val += '"'; i += 2; continue; }
            i++;
            break;
          }
          val += raw[i++];
        }
        let tail = '';
        while (i < raw.length && raw[i] !== ',' && raw[i] !== '\\r' && raw[i] !== '\\n') tail += raw[i++];
        const combined = tail.trim() ? val + tail.trimEnd() : val;
        if (combined.length > 0) tags.push(combined);
      } else {
        const start = i;
        while (i < raw.length && raw[i] !== ',' && raw[i] !== '\\r' && raw[i] !== '\\n') i++;
        const clean = raw.slice(start, i).trim();
        if (clean.length > 0) tags.push(clean);
      }
    }
    return tags;
  }

  function formatFieldValue(field, value) {
    if (value === undefined || value === null) return '';
    if (field.kind === 'tags') return formatTagsValue(value);
    const str = String(value);
    if (field.kind === 'date' && /^\\d{4}-\\d{2}-\\d{2}T/.test(str)) return str.slice(0, 10);
    if (field.kind === 'datetime' && /^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}/.test(str)) return str.slice(0, 16);
    return str;
  }

  function scalarInputType(kind) {
    if (kind === 'date') return 'date';
    if (kind === 'datetime') return 'datetime-local';
    if (kind === 'email') return 'email';
    if (kind === 'url') return 'url';
    if (kind === 'number' || kind === 'integer') return 'number';
    return 'text';
  }

  function parseScalarInput(field, raw) {
    if (field.kind === 'number' || field.kind === 'integer') {
      const t = raw.trim();
      if (t === '') return undefined;
      const n = Number(t);
      return Number.isFinite(n) ? n : raw;
    }
    if (field.kind === 'tags') return parseTagsValue(raw);
    if (field.kind === 'enum') {
      if (raw === '' && !field.required) return undefined;
      if (field.enumType === 'number') {
        const n = Number(raw);
        return Number.isFinite(n) ? n : raw;
      }
      return raw;
    }
    if (raw === '' && !field.required) return undefined;
    return raw;
  }

  function setNestedValue(obj, path, value) {
    const parts = [];
    const re = /([^.[\\]]+)|\\[(\\d+)\\]/g;
    let m;
    while ((m = re.exec(path)) !== null) {
      parts.push(m[1] !== undefined ? m[1] : Number(m[2]));
    }
    if (parts.length === 0) return;
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      const key = parts[i];
      const nextKey = parts[i + 1];
      if (cur[key] === undefined || cur[key] === null || typeof cur[key] !== 'object') {
        cur[key] = typeof nextKey === 'number' ? [] : {};
      }
      cur = cur[key];
    }
    const last = parts[parts.length - 1];
    if (value === undefined) delete cur[last];
    else cur[last] = value;
  }

  function getNestedValue(obj, path) {
    const parts = [];
    const re = /([^.[\\]]+)|\\[(\\d+)\\]/g;
    let m;
    while ((m = re.exec(path)) !== null) {
      parts.push(m[1] !== undefined ? m[1] : Number(m[2]));
    }
    let cur = obj;
    for (const key of parts) {
      if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
      cur = cur[key];
    }
    return cur;
  }

  function buildSchemaForm(container, entry, draftData, errors, onFieldChange, onRerender) {
    container.textContent = '';

    if (entry.schemaWarning) {
      container.appendChild(el('div', { class: 'pru-notice', role: 'status' }, entry.schemaWarning));
    }

    const errEntries = Object.entries(errors || {});
    if (errEntries.length > 0) {
      const notice = el('div', { class: 'pru-notice', 'data-tone': 'error', role: 'alert' });
      notice.appendChild(el('strong', null, 'Please fix the following errors:'));
      const list = el('ul', { class: 'pru-err-list' });
      for (const [k, msg] of errEntries) {
        list.appendChild(el('li', null, k ? k + ': ' + msg : msg));
      }
      notice.appendChild(list);
      container.appendChild(notice);
    }

    if (!entry.fields) {
      const wrap = el('div', { class: 'pru-field' });
      wrap.appendChild(el('label', { for: 'pru-raw-yaml' }, 'Frontmatter (YAML)'));
      const ta = el('textarea', {
        id: 'pru-raw-yaml',
        class: 'pru-textarea pru-md-textarea',
        'aria-invalid': errors && errors.__frontmatter_yaml ? 'true' : undefined,
      });
      ta.value = entry.rawFrontmatterYaml || '';
      ta.addEventListener('input', () => onFieldChange('__frontmatter_yaml', ta.value));
      wrap.appendChild(ta);
      if (errors && errors.__frontmatter_yaml) {
        wrap.appendChild(el('p', { class: 'pru-err', role: 'alert' }, errors.__frontmatter_yaml));
      }
      container.appendChild(wrap);
      return;
    }

    function appendMeta(parent, id, hint, err) {
      if (hint) parent.appendChild(el('p', { id: id + '-hint', class: 'pru-hint' }, hint));
      if (err) parent.appendChild(el('p', { id: id + '-err', class: 'pru-err', role: 'alert' }, err));
    }

    function renderFieldNode(field, path, value) {
      const id = 'pru-f-' + path.replace(/[^a-zA-Z0-9_-]/g, '_');
      const err = errors ? errors[path] : undefined;

      if (field.kind === 'boolean') {
        const wrap = el('div', { class: 'pru-field' });
        const lbl = el('label', { class: 'pru-switch', for: id });
        const cb = el('input', {
          type: 'checkbox',
          role: 'switch',
          id,
          'aria-invalid': err ? 'true' : undefined,
        });
        cb.checked = value === true;
        cb.addEventListener('change', () => onFieldChange(path, cb.checked));
        lbl.appendChild(cb);
        lbl.appendChild(el('span', null, field.label));
        wrap.appendChild(lbl);
        appendMeta(wrap, id, field.description, err);
        return wrap;
      }

      if (field.kind === 'enum') {
        const wrap = el('div', { class: 'pru-field' });
        const lbl = el('label', { for: id }, field.label);
        if (field.required) lbl.appendChild(el('span', { class: 'pru-req', 'aria-hidden': 'true' }, '*'));
        wrap.appendChild(lbl);
        const sel = el('select', {
          id,
          class: 'pru-select',
          required: field.required,
          'aria-invalid': err ? 'true' : undefined,
        });
        const cur = value === undefined || value === null ? '' : String(value);
        if (!field.required) {
          const opt = el('option', { value: '' }, '— Select —');
          opt.selected = cur === '';
          sel.appendChild(opt);
        }
        for (const o of field.options || []) {
          const s = String(o);
          const opt = el('option', { value: s }, s);
          opt.selected = s === cur;
          sel.appendChild(opt);
        }
        sel.addEventListener('change', () => onFieldChange(path, parseScalarInput(field, sel.value)));
        wrap.appendChild(sel);
        appendMeta(wrap, id, field.description, err);
        return wrap;
      }

      if (field.kind === 'object') {
        const fs = el('fieldset', { class: 'pru-fieldset', id });
        const leg = el('legend', null, field.label);
        if (field.required) leg.appendChild(el('span', { class: 'pru-req', 'aria-hidden': 'true' }, '*'));
        fs.appendChild(leg);
        appendMeta(fs, id, field.description, err);
        const rec = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
        for (const child of field.fields || []) {
          fs.appendChild(renderFieldNode(child, path + '.' + child.key, rec[child.key]));
        }
        return fs;
      }

      if (field.kind === 'object-array') {
        const fs = el('fieldset', { class: 'pru-fieldset', id });
        const leg = el('legend', null, field.label);
        if (field.required) leg.appendChild(el('span', { class: 'pru-req', 'aria-hidden': 'true' }, '*'));
        fs.appendChild(leg);
        appendMeta(fs, id, field.description, err);
        const rows = Array.isArray(value) ? value : [];
        rows.forEach((rowVal, idx) => {
          const card = el('div', { class: 'pru-row-card' });
          const head = el('div', { class: 'pru-row-head' });
          head.appendChild(el('strong', null, 'Row ' + (idx + 1)));
          const btns = el('div', { class: 'pru-row-btns' });
          const upBtn = el('button', { type: 'button', class: 'pru-btn pru-btn-sm', disabled: idx === 0 }, '↑');
          upBtn.setAttribute('aria-label', 'Move ' + field.label + ' row ' + (idx + 1) + ' up');
          upBtn.addEventListener('click', () => {
            const next = rows.slice();
            [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
            onFieldChange(path, next);
            onRerender();
          });
          const dnBtn = el('button', { type: 'button', class: 'pru-btn pru-btn-sm', disabled: idx === rows.length - 1 }, '↓');
          dnBtn.setAttribute('aria-label', 'Move ' + field.label + ' row ' + (idx + 1) + ' down');
          dnBtn.addEventListener('click', () => {
            const next = rows.slice();
            [next[idx + 1], next[idx]] = [next[idx], next[idx + 1]];
            onFieldChange(path, next);
            onRerender();
          });
          const rmBtn = el('button', { type: 'button', class: 'pru-btn pru-btn-sm pru-btn-danger' }, 'Remove');
          rmBtn.addEventListener('click', () => {
            const next = rows.slice();
            next.splice(idx, 1);
            onFieldChange(path, next);
            onRerender();
          });
          btns.append(upBtn, dnBtn, rmBtn);
          head.appendChild(btns);
          card.appendChild(head);
          const rec = rowVal && typeof rowVal === 'object' && !Array.isArray(rowVal) ? rowVal : {};
          for (const child of field.fields || []) {
            card.appendChild(renderFieldNode(child, path + '[' + idx + '].' + child.key, rec[child.key]));
          }
          fs.appendChild(card);
        });
        const addBtn = el('button', { type: 'button', class: 'pru-btn pru-btn-sm' }, '+ Add ' + field.label + ' row');
        addBtn.addEventListener('click', () => {
          onFieldChange(path, [...rows, {}]);
          onRerender();
        });
        fs.appendChild(addBtn);
        return fs;
      }

      const wrap = el('div', { class: 'pru-field' });
      const lbl = el('label', { for: id }, field.label);
      if (field.required) lbl.appendChild(el('span', { class: 'pru-req', 'aria-hidden': 'true' }, '*'));
      wrap.appendChild(lbl);
      const valStr = formatFieldValue(field, value);
      let control;
      if (field.kind === 'textarea') {
        control = el('textarea', {
          id,
          class: 'pru-textarea',
          required: field.required,
          'aria-invalid': err ? 'true' : undefined,
        });
        control.value = valStr;
      } else {
        control = el('input', {
          type: scalarInputType(field.kind),
          id,
          class: 'pru-input',
          required: field.required,
          min: field.min,
          max: field.max,
          step: field.step,
          minlength: field.minLength,
          maxlength: field.maxLength,
          pattern: field.pattern,
          'aria-invalid': err ? 'true' : undefined,
        });
        control.value = valStr;
      }
      control.addEventListener('input', () => {
        onFieldChange(path, parseScalarInput(field, control.value));
      });
      wrap.appendChild(control);
      const hint = field.kind === 'tags'
        ? (field.description ? field.description + ' (comma-separated; quote tags containing commas)' : 'Comma-separated list of tags (quote tags containing commas)')
        : field.description;
      appendMeta(wrap, id, hint, err);
      return wrap;
    }

    for (const field of entry.fields) {
      container.appendChild(renderFieldNode(field, field.key, draftData[field.key]));
    }
  }

  function createDrawerController(deps) {
    const { drawer, state, saveSessionState, renderToolbar, renderHighlights, matchingBodyAnchors, replaceAnchorHtml, scheduleBodyPreview, setDirty, persistInline } = deps;
    let footerEl = null;

    function renderFooter() {
      if (!footerEl) return;
      footerEl.textContent = '';

      const fullLink = state.entry && state.entry.editUrl
        ? el('a', { class: 'pru-btn pru-btn-ghost pru-btn-sm', href: state.entry.editUrl }, 'Open full CMS')
        : el('span', { class: 'pru-hint' }, '');

      const actions = el('div', { class: 'pru-foot-actions' });
      const revertBtn = el('button', {
        type: 'button',
        class: 'pru-btn pru-btn-sm',
        disabled: !state.dirty || state.saving,
      }, 'Revert');
      revertBtn.addEventListener('click', () => {
        if (!state.entry) return;
        state.draftData = cloneVal(state.entry.data || {});
        state.draftYaml = state.entry.rawFrontmatterYaml || '';
        state.draftBody = state.entry.body || '';
        state.errors = {};
        for (const t of state.fieldTargets) t.el.textContent = t.originalText;
        for (const a of matchingBodyAnchors()) {
          const orig = state.originalBodyHtml.get(a);
          if (orig !== undefined) replaceAnchorHtml(a, orig);
        }
        setDirty(false);
        render();
        renderHighlights();
      });

      const saveBtn = el('button', {
        type: 'button',
        class: 'pru-btn pru-btn-sm pru-btn-primary',
        disabled: !state.dirty || state.saving,
      }, state.saving ? 'Saving…' : 'Save changes');
      saveBtn.addEventListener('click', () => void save());

      actions.append(revertBtn, saveBtn);
      footerEl.append(fullLink, actions);
    }

    async function save() {
      if (!state.entry) return;
      const payload = {
        collection: state.activeRef.collection,
        slug: state.activeRef.slug,
        locale: state.activeRef.locale,
        body: state.draftBody,
        ...(state.entry.fields ? { data: state.draftData } : { rawFrontmatterYaml: state.draftYaml }),
      };
      await persistInline(payload);
    }

    function render() {
      drawer.hidden = !state.drawerOpen;
      if (!state.drawerOpen) return;
      drawer.textContent = '';

      const head = el('div', { class: 'pru-drawer-head' });
      const titleWrap = el('div', { class: 'pru-drawer-title-wrap' });
      const titleText = (state.draftData && typeof state.draftData.title === 'string' && state.draftData.title.trim())
        ? state.draftData.title
        : state.activeRef.slug;
      titleWrap.appendChild(el('h2', { class: 'pru-drawer-title' }, titleText));
      titleWrap.appendChild(el('p', { class: 'pru-drawer-sub' },
        state.activeRef.collection + '/' + state.activeRef.slug + (state.activeRef.locale ? ' · ' + state.activeRef.locale : ''),
      ));
      const closeBtn = el('button', { type: 'button', class: 'pru-btn pru-btn-sm', 'aria-label': 'Close CMS panel' }, 'Close');
      closeBtn.addEventListener('click', () => {
        state.drawerOpen = false;
        saveSessionState();
        renderToolbar();
        render();
      });
      head.append(titleWrap, closeBtn);

      const tabs = el('div', { class: 'pru-tabs', role: 'tablist', 'aria-label': 'Editor sections' });
      const fieldsTab = el('button', {
        type: 'button',
        role: 'tab',
        class: 'pru-tab',
        'aria-selected': state.tab === 'fields' ? 'true' : 'false',
      }, 'Frontmatter');
      fieldsTab.addEventListener('click', () => {
        state.tab = 'fields';
        saveSessionState();
        render();
      });
      const mdTab = el('button', {
        type: 'button',
        role: 'tab',
        class: 'pru-tab',
        'aria-selected': state.tab === 'markdown' ? 'true' : 'false',
      }, 'Markdown body');
      mdTab.addEventListener('click', () => {
        state.tab = 'markdown';
        saveSessionState();
        render();
      });
      tabs.append(fieldsTab, mdTab);

      const body = el('div', { class: 'pru-drawer-body', role: 'tabpanel' });
      if (!state.entry) {
        body.appendChild(el('p', { class: 'pru-hint' }, 'Loading entry…'));
      } else if (state.tab === 'fields') {
        buildSchemaForm(
          body,
          state.entry,
          state.draftData,
          state.errors,
          (path, value) => {
            if (path === '__frontmatter_yaml') {
              state.draftYaml = String(value);
            } else {
              setNestedValue(state.draftData, path, value);
              if (typeof value === 'string') {
                for (const t of state.fieldTargets) {
                  if (t.path === path) t.el.textContent = value;
                }
                if (state.editMode) deps.scheduleHighlights();
              }
            }
            setDirty(true);
          },
          () => render(),
        );
      } else {
        const wrap = el('div', { class: 'pru-field pru-field-grow' });
        wrap.appendChild(el('label', { for: 'pru-drawer-body' }, 'Markdown content'));
        wrap.appendChild(el('p', { class: 'pru-hint' },
          matchingBodyAnchors().length > 0
            ? 'Changes preview live inside the page as you type. Press Save to write the .md file.'
            : 'Edit Markdown below and press Save to update the .md file.',
        ));
        const ta = el('textarea', { id: 'pru-drawer-body', class: 'pru-textarea pru-md-textarea' });
        ta.value = state.draftBody;
        ta.addEventListener('input', () => {
          state.draftBody = ta.value;
          setDirty(true);
          scheduleBodyPreview(ta.value);
        });
        wrap.appendChild(ta);
        body.appendChild(wrap);
      }

      footerEl = el('div', { class: 'pru-drawer-foot' });
      renderFooter();
      drawer.append(head, tabs, body, footerEl);
    }

    return { render, renderFooter, save };
  }
`
