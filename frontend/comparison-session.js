// One recent comparison per repository/submodule, in memory only. No Git reads.
(function (global) {
  const pathKey = value => {
    const path = String(value || '').replace(/\\/g, '/').replace(/\/$/, '');
    return /^[a-z]:/i.test(path) ? path.toLowerCase() : path;
  };
  function createStore(limit = 8) {
    const entries = new Map();
    return {
      save(owner, repository, snapshot) {
        if (!owner || !repository) return;
        const key = JSON.stringify([pathKey(owner), pathKey(repository)]);
        entries.delete(key);
        entries.set(key, { owner: pathKey(owner), repository: pathKey(repository), snapshot });
        while (entries.size > limit) entries.delete(entries.keys().next().value);
      },
      get(owner, repository = '') {
        const candidates = [...entries.values()].reverse();
        return candidates.find(entry => entry.owner === pathKey(owner)
          && (!repository || entry.repository === pathKey(repository)))?.snapshot || null;
      },
    };
  }
  function draft(previous, identity, left, right) {
    return previous?.identity === identity && previous.appliedLeft === left && previous.appliedRight === right
      ? previous : { identity, appliedLeft: left || '', appliedRight: right || '', left: left || '', right: right || '' };
  }
  function copyRevision(result, side, draftValue, appliedValue, loading) {
    if (loading || String(draftValue || '').trim() !== String(appliedValue || '').trim()) return '';
    const value = result?.[side + '_revision'] || result?.[side + 'Revision'];
    return /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(value || '') ? value : '';
  }
  const api = { createStore, draft, copyRevision };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.ComparisonSession = api;
})(typeof window !== 'undefined' ? window : globalThis);
