export const FRAME_HOOKS = String.raw`(() => {
  if (!globalThis.__name) globalThis.__name = (t) => t;
  if (window.__fortind) return;
  const MAX = 60 * 1024 * 1024;
  const store = (window.__fortind = { writes: [], closes: 0, srcdocs: [], messages: [], htmlSets: [], total: 0 });
  const push = (arr, v, limit) => {
    try {
      if (arr.length >= limit || store.total > MAX) return;
      const s = typeof v === 'string' ? v : String(v);
      store.total += s.length;
      arr.push(s);
    } catch (e) {}
  };
  try {
    const D = Document.prototype;
    const w = D.write, wl = D.writeln, c = D.close;
    D.write = function (...a) { if (this === document) push(store.writes, JSON.stringify({ closes: store.closes, html: a.join('') }), 200); return w.apply(this, a); };
    D.writeln = function (...a) { if (this === document) push(store.writes, JSON.stringify({ closes: store.closes, html: a.join('') + '\n' }), 200); return wl.apply(this, a); };
    D.close = function (...a) { if (this === document) store.closes++; return c.apply(this, a); };
  } catch (e) {}
  try {
    const I = HTMLIFrameElement.prototype;
    const d = Object.getOwnPropertyDescriptor(I, 'srcdoc');
    if (d && d.set) Object.defineProperty(I, 'srcdoc', { ...d, set(v) { push(store.srcdocs, v, 20); return d.set.call(this, v); } });
    const sa = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (n, v) {
      if (this instanceof HTMLIFrameElement && String(n).toLowerCase() === 'srcdoc') push(store.srcdocs, v, 20);
      return sa.call(this, n, v);
    };
  } catch (e) {}
  try {
    const E = Element.prototype;
    for (const prop of ['innerHTML', 'outerHTML']) {
      const d = Object.getOwnPropertyDescriptor(E, prop);
      if (!d || !d.set) continue;
      Object.defineProperty(E, prop, { ...d, set(v) {
        if (this === document.documentElement || this === document.body) push(store.htmlSets, v, 20);
        return d.set.call(this, v);
      } });
    }
  } catch (e) {}
  try {
    window.addEventListener('message', (e) => {
      try {
        const s = typeof e.data === 'string' ? e.data : JSON.stringify(e.data);
        if (s && s.length > 2) push(store.messages, JSON.stringify({ origin: e.origin, data: s.slice(0, 40 * 1024 * 1024) }), 40);
      } catch (err) {}
    }, true);
  } catch (e) {}
})();`;
