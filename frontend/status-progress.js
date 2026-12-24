// Read-only hints for Explorer. No results go into the directory cache,
// the staging model or state.changes until the original IPC call resolves.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.GitDrillDownStatusProgress = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  function watch({ Channel, repository, folder, modules, current, paint, prioritize, log }) {
    if (!Channel || !modules?.length || !repository.head_oid) return null;
    const channel = new Channel();
    const statusPreview = { channel, folder, head: repository.head_oid, branch: repository.current_branch || '' };
    const roots = new Set(modules), checked = new Set(), changed = new Map(), parents = new Set();
    let closed = false, started = false, lastFolder = folder;
    const live = () => !closed && current();
    const preview = {
      count: 0, total: 0, rows: [], checked, roots,
      get label() { return `Submodules ${checked.size}/${this.total}`; },
      hint(entry) {
        const path = entry.relative_path;
        if (changed.has(path)) return changed.get(path);
        if (parents.has(path)) return { status: '•' };
        // A parent-level gitlink result cannot verify internal files, the
        // checkout marker, or the state of a module omitted from a preview.
        if (checked.has(path) && this.rows.length === this.count && entry.submodule_state !== 'no_marker') {
          return { checked: true };
        }
        return null;
      },
    };
    channel.onmessage = event => {
      if (!live()) return;
      if (event.phase === 'fallback') {
        started = false;
        paint(null);
        return;
      }
      if (event.phase === 'parent') started = true;
      if (!started) return;
      preview.total = event.total;
      preview.count = event.count;
      for (const path of event.checked) checked.add(path);
      for (const row of event.changes) {
        preview.rows.push(row);
        changed.set(row.path, row);
        for (let i = row.path.lastIndexOf('/'); i > 0; i = row.path.lastIndexOf('/', i - 1)) {
          parents.add(row.path.slice(0, i));
        }
      }
      paint(preview);
      if (event.phase === 'parent') log(`phase=parent_visible changes=${event.count} modules=${event.total}`);
    };
    return {
      args: { statusPreview },
      pending: live,
      current: () => live() && started ? preview : null,
      focus(next) {
        if (!live() || next === lastFolder) return;
        lastFolder = next;
        // A hint affects only the next batch. Never await it on the click path.
        prioritize({ channelId: channel.id, folder: next }).catch(() => {});
      },
      close() { closed = true; channel.onmessage = () => {}; },
    };
  }
  return { watch };
});

