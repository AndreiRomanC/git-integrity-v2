// Temporary investigation aid. Remove this module and its two capture hooks
// after author attribution is verified. It never requests Git/history data.
(function (root) {
  'use strict';
  const ENABLED = true, MAX_ITEMS = 10000, MAX_WITNESSES = 12;
  const text = value => String(value ?? '').slice(0, 2048);
  function id(value) {
    let hash = 2166136261;
    for (const char of String(value || '')) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
    return (hash >>> 0).toString(16).padStart(8, '0');
  }
  const identity = author => author ? {id:id(author.key), name:text(author.name)} : null;
  const paths = row => [...new Set([row.relative_path, row.local?.relative_path, row.remote?.relative_path].filter(Boolean))];
  function witness(touch) {
    // Deliberate allowlist: no messages, bodies, remote URLs, credentials or
    // absolute worktree paths. Relative item paths are necessary for diagnosis.
    return {commit:text(touch.commit), parent:text(touch.parent), date:text(touch.date), kind:text(touch.kind), change:text(touch.change),
      side:text(touch.side), first_parent:touch.direct ?? null, is_merge:touch.is_merge ?? null,
      witness_path:text(touch.witness_path || touch.path), repository_id:text(touch.repository_id),
      before_revision:text(touch.before_revision), after_revision:text(touch.after_revision)};
  }
  function selectedEvidence(row, author) {
    return paths(row).flatMap(path => (author?.evidence?.[path] || []).map(touch => ({...touch, path})));
  }
  function create({send, authorMatches, defer = fn => setTimeout(fn, 0), enabled = ENABLED, onError = () => {}}) {
    const pending = new Map(), previous = new Map(), objectIds = new WeakMap();
    let nextObject = 0, sequence = 0, scheduled = false, running = false, skipped = 0;
    const session = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    const ref = object => { if (!object || typeof object !== 'object') return ''; if (!objectIds.has(object)) objectIds.set(object, ++nextObject); return objectIds.get(object); };
    const pause = () => new Promise(resolve => defer(resolve));
    const encoder = new TextEncoder();
    async function write(events) {
      let batch = [], bytes = 0;
      for (const event of events) {
        const record = {schema:1, at:new Date().toISOString(), session, ...event};
        let line = JSON.stringify(record), size = encoder.encode(line).length;
        // Bound by UTF-8 bytes, not JS character count. Never send a batch
        // that the writer will reject or silently truncate.
        if (size > 48 * 1024) {
          for (const field of ['selected_author_history','selected_author_introductions']) {
            if (record[field]) record[field] = {...record[field], witnesses:record[field].witnesses.slice(0,1), truncated:true};
          }
          record.diagnostic_detail_truncated = true;
          line = JSON.stringify(record); size = encoder.encode(line).length;
        }
        if (size > 48 * 1024) {
          line = JSON.stringify({schema:1, session, at:new Date().toISOString(), event:'item',
            capture_id:record.capture_id, comparison_id:record.comparison_id, item:record.item,
            diagnostic_detail_truncated:true, reason:'record-size-limit'});
          size = encoder.encode(line).length;
        }
        if (batch.length && bytes + size > 128 * 1024) { await send(batch); batch = []; bytes = 0; }
        batch.push(line); bytes += size;
      }
      if (batch.length) await send(batch);
    }
    function capture(input) {
      if (!enabled || !input.snapshot) return;
      try {
        const m = input.model, o = input.options;
        const signature = JSON.stringify([ref(input.snapshot), ref(input.scopeRows), ref(m?.authors), ref(m?.introductions),
          m?.mode, m?.selected, !!m?.pending, !!m?.introductionPending, !!m?.error, !!m?.introductionError,
          o.flat, o.path, o.query, o.filter, o.folderTerms, input.blocked]);
        if (previous.get(input.channel) === signature) return;
        previous.set(input.channel, signature);
        if (pending.has(input.channel)) skipped++;
        // Models are mutable when the selector changes. Pin this display's
        // metadata/sets; row arrays and metadata responses themselves are immutable.
        pending.set(input.channel, {...input, model:m ? {...m} : null, options:{...o, sourceRows:undefined}, capture_id:++sequence});
        if (!scheduled && !running) { scheduled = true; defer(drain); }
      } catch (_) { onError(); }
    }
    async function record(input) {
      const {channel, snapshot, model:m, options:o, view, scopeRows, blocked, capture_id} = input;
      const c = m?.context || input.context || {};
      const comparison = {repository_id:id(c.repositoryPath?.replace(/\\/g,'/').replace(/\/$/, '')),
        module:text(c.submodulePath || c.repositoryName), external_owner:text(c.owner), left:text(c.leftRevision || snapshot.left_revision || snapshot.leftRevision),
        right:text(c.rightRevision || snapshot.right_revision || snapshot.rightRevision || snapshot.remote_revision),
        workspace:!!o.workspace, parent:c.parentComparison ? {repository_id:id(c.parentComparison.repositoryPath),
          left:text(c.parentComparison.leftRevision), right:text(c.parentComparison.rightRevision), module:text(c.parentComparison.relativePath)} : null};
      const common = {comparison_id:id(JSON.stringify(comparison)), capture_id, channel};
      const mode = m?.mode || 'all';
      const selected = ['all','shared'].includes(mode) ? null : m?.selected;
      const history = m?.authors?.find(a => a.key === selected);
      const integrations = m?.introductions?.find(a => a.key === selected);
      const phase = (data, error, busy) => error ? 'error' : busy ? 'pending' : data ? 'loaded' : 'not-loaded';
      const attribution = {history:phase(m?.authors,m?.error,m?.pending), introductions:phase(m?.introductions,m?.introductionError,m?.introductionPending)};
      const universe = scopeRows || view.rows;
      const candidates = new Set(view.candidates), matching = new Set(view.matching), displayed = new Set(blocked ? [] : view.rows);
      const rawEvidence = (author, row) => {
        const all = selectedEvidence(row, author);
        return {count:all.length, truncated:all.length > MAX_WITNESSES, witnesses:all.slice(0,MAX_WITNESSES).map(witness)};
      };
      const contributors = m?.authors ? m.contributorsByPath : null;
      await write([{...common,event:'view', comparison, scope:text(o.path), view:o.flat ? 'list' : 'tree',
        filters:{mode, selected_author:identity(history || integrations) || (selected ? {id:id(selected), name:'unavailable'} : null),
          change_type:text(o.filter), query:text(o.query), folder_terms:(o.folderTerms || []).map(text)},
        attribution, blocked:!!blocked, universe:scopeRows ? 'loaded-comparison-leaves' : 'loaded-directory-only',
        counts:{items:universe.length, after_other_filters:view.candidates.length, author_matches:view.matching.length,
          displayed_rows:displayed.size, logged_items:Math.min(universe.length,MAX_ITEMS)},
        coalesced_views:skipped, note:'File-level eligibility; full endpoint diff. Missing evidence is not proof of no contribution.'}]);
      skipped = 0;
      const started = Date.now();
      for (let offset=0;offset<Math.min(universe.length,MAX_ITEMS);offset+=32) {
        await pause();
        const events = universe.slice(offset,Math.min(offset+32,MAX_ITEMS)).map(row => {
          const touches = rawEvidence(history,row), introductions = rawEvidence(integrations,row);
          const historyTouches = selectedEvidence(row,history);
          const ready = mode === 'all' || (['introduced','merged'].includes(mode) ? attribution.introductions : attribution.history) === 'loaded';
          const eligible = ready ? authorMatches(row,m) : null;
          const reasons = [];
          if (blocked) reasons.push('view-pending-or-unavailable');
          if (scopeRows && !candidates.has(row)) reasons.push('excluded-by-type-search-or-folder-filter');
          if (scopeRows && eligible !== true && mode !== 'all') {
            if (mode === 'all') reasons.push('no-author-filter');
            else if ((['introduced','merged'].includes(mode) ? attribution.introductions : attribution.history) !== 'loaded') reasons.push('attribution-not-ready');
            else if (mode === 'direct' && historyTouches.some(t => ['folder-submodule-conversion','unproven-structural-change'].includes(t.kind) && t.witness_path !== t.path)) reasons.push('structural-import-not-personal-file-edit');
            else if (mode === 'direct' && historyTouches.length && !historyTouches.some(t => t.direct === true)) reasons.push('merged-side-history-not-mainline');
            else reasons.push('no-match-in-selected-author-mode');
          }
          if (matching.has(row)) reasons.push(mode === 'all' ? 'all-differences' : 'matches-selected-author-mode');
          if (!displayed.has(row) && matching.has(row) && !o.flat) reasons.push('matching-descendant-in-tree');
          if (!scopeRows) reasons.push('leaf-scope-not-loaded');
          const found = new Map(paths(row).flatMap(path => [...(contributors?.get(path)?.values() || [])].map(identity).map(a => [a.id,a])));
          return {...common,event:'item', item:text(row.relative_path), status:text(row.status),
            left:{path:text(row.local?.relative_path),kind:text(row.local?.kind)}, right:{path:text(row.remote?.relative_path),kind:text(row.remote?.kind)},
            candidate:scopeRows ? candidates.has(row) : null, author_eligible:eligible, matches_all_filters:scopeRows ? matching.has(row) : null,
            displayed:displayed.has(row), reasons, contributors:[...found.values()].slice(0,32), contributor_count:contributors ? found.size : null,
            selected_author_history:touches, selected_author_introductions:introductions};
        });
        await write(events);
      }
      await write([{...common,event:'end', logged_items:Math.min(universe.length,MAX_ITEMS), truncated:universe.length>MAX_ITEMS,
        omitted_items:Math.max(0,universe.length-MAX_ITEMS), diagnostic_ms:Date.now()-started}]);
    }
    async function drain() {
      scheduled = false; running = true;
      try {
        while (pending.size) {
          const [channel,input] = pending.entries().next().value; pending.delete(channel);
          try { await record(input); } catch (_) { try { onError(); } catch (_) {} }
        }
      } finally { running = false; }
    }
    return {capture};
  }
  const api = {create, ENABLED};
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ComparisonDiagnostics = api;
})(typeof window === 'undefined' ? globalThis : window);
