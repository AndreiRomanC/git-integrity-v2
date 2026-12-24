// Read-only navigation: one in-flight verification per repository/open context.
// No timer, persistent cache, remote fetch or recursive submodule inspection.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.GitDrillDownNavigationRefresh = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  function create({ invoke, current, changed = () => {}, refreshed = () => {}, log = () => {}, preview = () => null }) {
    const jobs = new Map();
    // Clean owns temporary checkouts until its final display refresh, including
    // recovery after failure. Browsing must not inspect those intermediate HEADs.
    const updates = new Map(), epochs = new Map();
    const isUpdating = owner => (updates.get(owner)?.size || 0) > 0;
    function beginUpdate(owner) {
      const token = {};
      if (!updates.has(owner)) updates.set(owner, new Set());
      updates.get(owner).add(token);
      epochs.set(owner, (epochs.get(owner) || 0) + 1);
      changed();
      return () => {
        if (!updates.get(owner)?.delete(token)) return;
        if (isUpdating(owner)) return;
        updates.delete(owner);
        for (const [id, job] of jobs) if (job.target.owner === owner && job.phase === 'updating') jobs.delete(id);
        for (const [id, value] of verifiedHeads) if (value.target.owner === owner) verifiedHeads.delete(id);
        changed();
      };
    }
    // Identity only, not another status cache. An externally checked-out child
    // must not reuse a still-young status snapshot from its previous HEAD.
    const verifiedHeads = new Map();
    const key = t => JSON.stringify([t.owner, t.generation, t.repositoryPath, t.rootHead, t.rootBranch]);
    const sameHead = (a, b) => a.head_oid === b.head_oid && a.branch === b.branch;
    function ensure(target, { readStatus = false, completeWith = null } = {}) {
      const id = key(target);
      const existing = jobs.get(id);
      if (existing) return existing.promise;
      // Drop obsolete UI bookkeeping; already-running reads still finish, but
      // current() prevents them from publishing into a different repository.
      for (const [oldId, job] of jobs) if (!current(job.target)) jobs.delete(oldId);
      for (const [oldId, value] of verifiedHeads) if (!current(value.target)) verifiedHeads.delete(oldId);
      const job = { target, phase: 'checking', error: '', promise: null, refreshStartedAt: null };
      const started = Date.now();
      const epoch = epochs.get(target.owner) || 0;
      const interrupted = () => epoch !== (epochs.get(target.owner) || 0);
      const deferred = () => {
        job.phase = 'updating'; changed(); log('deferred_update', target, Date.now() - started);
        return { deferred: true };
      };
      jobs.set(id, job);
      job.promise = Promise.resolve().then(async () => {
        if (!current(target)) return { obsolete: true };
        if (isUpdating(target.owner)) return deferred();
        if (interrupted()) return { obsolete: true };
        const before = await invoke('navigation_status', { repositoryPath: target.repositoryPath });
        if (!current(target)) return { obsolete: true };
        if (isUpdating(target.owner)) return deferred();
        if (interrupted()) return { obsolete: true };
        if (target.expectedHead && !sameHead(before, target.expectedHead)) {
          throw new Error('The repository branch or HEAD changed outside the app. Use Refresh repository before continuing.');
        }
        const forceFresh = !target.expectedHead && !sameHead(before, verifiedHeads.get(id)?.head || {});
        // After Fetch the UI needs the current status snapshot even if another
        // reader already warmed it. Reuse that snapshot; do not force a scan.
        if (before.fresh && !forceFresh && !readStatus) return { refreshed: false };
        job.phase = 'refreshing'; job.refreshStartedAt = Date.now(); changed(); log('started', target, Date.now() - started);
        // Uses the same backend single-flight status scan and mutation epochs
        // as Working tree/Refresh; navigation clicks join, never queue reruns.
        // A normal root recheck can report progress to the current folder.
        // Leave child verification and post-mutation refreshes on their usual path.
        const listener = !target.submodulePath && !readStatus && !completeWith
          ? preview(target, () => !interrupted() && current(target) && !isUpdating(target.owner)) : null;
        let changes;
        try {
          changes = await invoke('refresh_navigation_status', {
            repositoryPath: target.repositoryPath, headOid: before.head_oid, branch: before.branch, forceFresh,
            ...listener?.args,
          });
        } finally { listener?.close(); }
        if (!current(target)) return { obsolete: true };
        if (isUpdating(target.owner)) return deferred();
        if (interrupted()) return { obsolete: true };
        await refreshed(target, changes);
        verifiedHeads.set(id, { target, head: before });
        log('completed', target, Date.now() - started);
        return { refreshed: true };
      }).catch(error => {
        if (current(target) && isUpdating(target.owner)) return deferred();
        if (interrupted() || !current(target)) return { obsolete: true };
        if (current(target)) {
          job.phase = 'error'; job.error = String(error?.message || error);
          log('failed', target, Date.now() - started);
        }
        throw error;
      }).finally(async () => {
        // A post-Fetch refs read belongs to the same read-only verification.
        // Do not release its write barrier if status finishes first. Errors
        // from that companion read are reported by the caller, not hidden.
        if (completeWith) await Promise.allSettled([completeWith]);
        if (!['error', 'updating'].includes(job.phase) || !current(target) || (job.phase === 'updating' && !isUpdating(target.owner))) {
          if (jobs.get(id) === job) jobs.delete(id);
        }
        changed();
      });
      changed();
      return job.promise;
    }
    return {
      ensure, beginUpdate, isUpdating,
      // Exempt only a finished error in a disjoint child. Never bypass
      // verification of the parent, this path, its ancestors or descendants.
      allowsRecovery(owner, relative) {
        const path = String(relative || '').replaceAll('\\', '/').toLowerCase();
        if (!owner || isUpdating(owner) || path.split('/').some(part => !part || part === '.' || part === '..')) return false;
        const active = [...jobs.values()].filter(job => current(job.target));
        return active.length > 0 && active.every(({ target, phase }) => {
          const child = String(target.submodulePath || '').replaceAll('\\', '/').toLowerCase();
          return phase === 'error' && target.owner === owner && child && child !== path &&
            !child.startsWith(path + '/') && !path.startsWith(child + '/');
        });
      },
      states: () => [...jobs.values()].filter(job => current(job.target)),
      retry: () => { for (const [id, job] of jobs) if (job.phase === 'error') jobs.delete(id); changed(); },
    };
  }
  return { create };
});
