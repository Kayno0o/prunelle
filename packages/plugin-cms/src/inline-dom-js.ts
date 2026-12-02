// DOM discovery helpers (HTML comment body anchors & matching frontmatter text nodes)
// for @prunellejs/cms in-page editing.

export const INLINE_DOM_JS = `
  function entryId(ref) {
    return ref.collection + '\\0' + (ref.locale || '') + '\\0' + ref.slug;
  }

  function decodePart(s) {
    try { return decodeURIComponent(s); } catch (_err) { return s; }
  }

  // Discover <!--pru-cms:col:slug:locale:__body--> ... <!--/pru-cms--> comment anchors
  function findBodyAnchors() {
    const anchors = [];
    const stack = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_COMMENT);
    let node;
    while ((node = walker.nextNode())) {
      const text = (node.nodeValue || '').trim();
      if (text.startsWith('pru-cms:')) {
        const parts = text.slice('pru-cms:'.length).split(':');
        if (parts.length === 4 && parts[3] === '__body') {
          stack.push({
            start: node,
            collection: decodePart(parts[0]),
            slug: decodePart(parts[1]),
            locale: decodePart(parts[2]) || undefined,
          });
        }
      } else if (text === '/pru-cms' && stack.length > 0) {
        const opened = stack.pop();
        if (opened.start.parentNode === node.parentNode) {
          anchors.push({ ...opened, end: node });
        }
      }
    }
    return anchors;
  }

  function isNodeInsideBodyAnchor(node, anchors) {
    for (const a of anchors) {
      const parent = a.start.parentNode;
      if (!parent) continue;
      let cur = a.start.nextSibling;
      while (cur && cur !== a.end) {
        if (cur === node || (cur.nodeType === 1 && cur.contains(node))) return true;
        cur = cur.nextSibling;
      }
    }
    return false;
  }

  function measureAnchorRect(anchor) {
    let top = Infinity, left = Infinity, right = -Infinity, bottom = -Infinity;
    let found = false;
    let cur = anchor.start.nextSibling;
    while (cur && cur !== anchor.end) {
      if (cur.nodeType === 1) {
        const r = cur.getBoundingClientRect();
        if (r.width > 0 || r.height > 0) {
          found = true;
          top = Math.min(top, r.top);
          left = Math.min(left, r.left);
          right = Math.max(right, r.right);
          bottom = Math.max(bottom, r.bottom);
        }
      }
      cur = cur.nextSibling;
    }
    if (!found && anchor.start.parentElement) {
      const pr = anchor.start.parentElement.getBoundingClientRect();
      return { top: pr.top, left: pr.left, width: Math.max(pr.width, 40), height: Math.max(pr.height, 28) };
    }
    if (!found) return null;
    return { top, left, width: Math.max(right - left, 24), height: Math.max(bottom - top, 24) };
  }

  function captureAnchorHtml(anchor) {
    const tmp = document.createElement('div');
    let cur = anchor.start.nextSibling;
    while (cur && cur !== anchor.end) {
      tmp.appendChild(cur.cloneNode(true));
      cur = cur.nextSibling;
    }
    return tmp.innerHTML;
  }

  function replaceAnchorHtml(anchor, html) {
    const parent = anchor.start.parentNode;
    if (!parent) return;
    let cur = anchor.start.nextSibling;
    while (cur && cur !== anchor.end) {
      const next = cur.nextSibling;
      parent.removeChild(cur);
      cur = next;
    }
    const tpl = document.createElement('template');
    tpl.innerHTML = trustedHtml.createHTML(html);
    parent.insertBefore(tpl.content, anchor.end);
  }

  function collectStringFieldDefs(entry, data) {
    const defs = [];
    if (Array.isArray(entry.fields)) {
      const walk = (fields, prefix) => {
        for (const f of fields) {
          const path = prefix ? prefix + '.' + f.key : f.key;
          if (f.kind === 'object' && Array.isArray(f.fields)) {
            walk(f.fields, path);
          } else if (f.kind === 'text' || f.kind === 'textarea' || f.kind === 'email' || f.kind === 'url') {
            defs.push({ path, label: f.label, multiline: f.kind === 'textarea' });
          }
        }
      };
      walk(entry.fields, '');
    } else if (data && typeof data === 'object') {
      for (const [k, v] of Object.entries(data)) {
        if (typeof v === 'string') defs.push({ path: k, label: k, multiline: v.includes('\\n') });
      }
    }
    return defs;
  }

  function findMatchingFieldTargets(entry, data, anchors) {
    const defs = collectStringFieldDefs(entry, data);
    const scope = document.querySelector('main') || document.body;
    const targets = [];
    const claimed = new Set();

    const walkElements = (root) => {
      const matched = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let tn;
      while ((tn = walker.nextNode())) {
        const parent = tn.parentElement;
        if (!parent || SKIP_TAGS.has(parent.tagName) || parent.closest('pru-cms-overlay')) continue;
        if (isNodeInsideBodyAnchor(parent, anchors)) continue;
        const txt = (tn.nodeValue || '').trim();
        if (txt.length < 2) continue;
        matched.push({ el: parent, text: txt });
      }
      return matched;
    };

    const candidates = walkElements(scope);
    const allCandidates = scope === document.body ? candidates : null;

    for (const def of defs) {
      const raw = getNestedValue(data, def.path);
      if (typeof raw !== 'string') continue;
      const needle = raw.trim();
      if (needle.length < 2) continue;
      let hit = candidates.find(c => !claimed.has(c.el) && c.el.textContent.trim() === needle);
      if (!hit && allCandidates === null) {
        const fallback = walkElements(document.body);
        hit = fallback.find(c => !claimed.has(c.el) && c.el.textContent.trim() === needle);
      }
      if (hit) {
        claimed.add(hit.el);
        targets.push({ ...def, el: hit.el, originalText: hit.el.textContent });
      }
    }
    return targets;
  }
`
