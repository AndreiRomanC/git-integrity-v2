(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ItemSelection = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function create() {
    let scope, anchor = '', selected = new Set();
    return {
      sync(key, visible) {
        if (key !== scope) { scope = key; selected.clear(); anchor = ''; }
        const allowed = new Set(visible);
        selected = new Set([...selected].filter(path => allowed.has(path)));
        if (!allowed.has(anchor)) anchor = '';
      },
      select(path, event = {}, visible = []) {
        if (!visible.includes(path)) return;
        const extend = event.ctrlKey || event.metaKey;
        if (event.shiftKey && visible.includes(anchor)) {
          const a = visible.indexOf(anchor), b = visible.indexOf(path);
          if (!extend) selected.clear();
          visible.slice(Math.min(a,b), Math.max(a,b)+1).forEach(p => selected.add(p));
        } else {
          if (!extend) selected.clear();
          if (extend && selected.has(path)) selected.delete(path); else selected.add(path);
          anchor = path;
        }
      },
      context(path, visible) { if (!selected.has(path)) this.select(path, {}, visible); },
      selectAll(visible) { selected = new Set(visible); anchor = visible[0] || ''; },
      has: path => selected.has(path), values: () => [...selected],
      clear() { selected.clear(); anchor = ''; },
    };
  }
  return { create };
});
