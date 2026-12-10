// Metadata cache keyed by immutable snapshot IDs and repository context.
// It never replaces rows or supplies file contents to the existing diff UI.
function createComparisonAuthorCache(invoke, capacity = 4) {
  const entries = new Map();
  const preferences = new Map();
  let activeKey = null;
  const scope = context => JSON.stringify([context.repositoryPath, context.submodulePath || '', context.owner || '', context.repositoryName || '']);
  function remember(model) {
    // Surviving attribution is an explicit choice for this exact comparison,
    // not a hidden preference inherited by another folder/revision/author.
    preferences.set(scope(model.context), { mode:model.mode, selected:model.selected });
    apply(model);
  }
  function apply(model) {
    const author = (comparisonUsesIntroductions(model) ? model.introductions : model.authors)?.find(author => author.key === model.selected);
    model.strictResult = model.strict.get(model.selected) || null;
    const base = new Set((model.mode === 'direct' ? comparisonBranchAuthorPaths(author) : model.mode === 'merged' ? comparisonMergeAuthorPaths(author) : model.mode === 'introduced' ? comparisonIntroducedAuthorPaths(author) : author?.paths) || []);
    model.paths = model.mode === 'all' ? null : model.mode === 'shared'
      ? new Set([...(model.contributorsByPath || [])].filter(([, authors]) => authors.size >= 2).map(([path]) => path))
      : comparisonAuthorStrict(model) ? new Set((model.strictResult?.result?.paths || []).filter(path => base.has(path))) : base;
  }
  return {
    get(context) {
      const key = JSON.stringify(context);
      if (!entries.has(key)) {
        entries.set(key, { context, authors: null, contributorsByPath:null, introductions:null, introductionError:'', introductionPending:null, mode:'all', selected: '', paths: null, directOnly: false, error: '', pending: null, strict: new Map(), strictResult: null });
        if (entries.size > capacity) entries.delete(entries.keys().next().value);
      }
      const model = entries.get(key);
      if (activeKey !== key) model.directOnly = false;
      activeKey = key;
      const preference = preferences.get(scope(context));
      if (preference && (preference.mode !== model.mode || preference.selected !== model.selected)) model.directOnly = false;
      Object.assign(model, preference || {});
      apply(model);
      return model;
    },
    async load(model) {
      if (model.pending) return model.pending;
      if (model.authors) return model.authors;
      model.error = '';
      // Reuse the metadata endpoint's exact-path support for committed folder
      // comparisons too. Keep this separate from the workspace marker: strict
      // attribution still receives two committed revisions, not a worktree.
      const { scopePaths, parentComparison, ...context } = model.context;
      const request = scopePaths ? {...context, comparisonPaths:scopePaths} : context;
      model.pending = Promise.resolve().then(() => invoke('comparison_authors', request))
        .then(authors => { model.authors = authors; model.contributorsByPath = comparisonContributorIndex(authors); model.structuralByPath = comparisonStructuralIndex(authors); apply(model); return authors; })
        .catch(error => { model.error = String(error); return null; })
        .finally(() => { model.pending = null; });
      return model.pending;
    },
    select(model, key, mode = 'touched') {
      model.directOnly = false;
      model.selected = key || '';
      model.mode = model.selected ? mode : 'all';
      remember(model);
    },
    setMode(model, mode) {
      if (!['all','touched','direct','shared','introduced','merged'].includes(mode)) throw new Error('Unknown contributor filter');
      model.mode = mode;
      model.directOnly = false;
      remember(model);
    },
    setDirectOnly(model, enabled) {
      model.directOnly = Boolean(enabled);
      remember(model);
    },
    async loadIntroductions(model, retry = false) {
      if (model.introductionPending) return model.introductionPending;
      if (model.introductions || (model.introductionError && !retry)) return model.introductions;
      model.introductionError = '';
      const { scopePaths, ...context } = model.context;
      const request = scopePaths ? {...context, comparisonPaths:scopePaths} : context;
      model.introductionPending = Promise.resolve().then(() => invoke('comparison_introductions', request))
        .then(authors => { model.introductions = authors; return authors; })
        .catch(error => { model.introductionError = String(error); return null; })
        .finally(() => { model.introductionPending = null; apply(model); });
      apply(model);
      return model.introductionPending;
    },
    async loadStrict(model, retry = false) {
      if (!comparisonAuthorStrict(model) || !model.authors) return null;
      const key = model.selected;
      let entry = model.strict.get(key);
      if (!entry) { entry = {result:null,error:'',pending:null}; model.strict.set(key,entry); }
      if (entry.pending) return entry.pending;
      if (entry.result || (entry.error && !retry)) return entry.result;
      entry.error = '';
      const candidatePaths = [...(model.authors.find(author => author.key === key)?.paths || [])];
      const { scopePaths, parentComparison, ...context } = model.context;
      entry.pending = Promise.resolve().then(() => invoke('comparison_author_contributions', {...context, authorKey:key, candidatePaths}))
        .then(result => { entry.result = result; return result; })
        .catch(error => { entry.error = String(error); return null; })
        .finally(() => { entry.pending = null; apply(model); });
      apply(model);
      return entry.pending;
    },
  };
}
function comparisonAuthorMatches(row, model) {
  if (comparisonAuthorMode(model) === 'shared') return comparisonAuthorContributors(row, model).length >= 2;
  return !model?.paths || comparisonRowPaths(row)
    .some(path => path && model.paths.has(path));
}
function comparisonRowPaths(row) {
  return [...new Set([row.relative_path, row.local?.relative_path, row.remote?.relative_path].filter(Boolean))];
}
// The directory endpoint supplies only immediate children. Load its leaf list
// on demand, pinned to the displayed revisions, and keep it on THAT snapshot.
// A late completion never installs a different directory or comparison.
async function loadComparisonLeafScope(scope, load, retry = false) {
  if (scope.pending) return scope.pending;
  if (scope.rows || (scope.error && !retry)) return scope.rows;
  scope.requested = true;
  scope.error = '';
  scope.pending = Promise.resolve().then(load)
    .then(result => { scope.rows = result.rows || []; return scope.rows; })
    .catch(error => { scope.error = String(error); return null; })
    .finally(() => { scope.pending = null; });
  return scope.pending;
}
// Filter leaves first, then project them onto the current directory. Never
// union unrelated children's authors to call a folder a "Shared file".
function comparisonViewRows(directoryRows, leafRows, model, {flat = false, query = '', filter = 'all', folderTerms = []} = {}) {
  const keywords = flat ? folderTerms.map(term => term.trim().replace(/\\/g, '/').toLowerCase()).filter(Boolean) : [];
  const folderMatches = comparisonFolderMatcher(leafRows || [], keywords);
  const visible = row => (filter === 'all' || row.status === filter) && folderMatches(row) && (!query ||
    [row.name, ...comparisonRowPaths(row)].filter(Boolean).join(' ').toLowerCase().includes(query));
  const candidates = (leafRows || []).filter(visible);
  const matching = candidates.filter(row => comparisonAuthorMatches(row, model));
  const descendants = new Map();
  for (const row of matching) {
    const parents = new Set();
    for (const path of comparisonRowPaths(row)) {
      const parts = path.split('/'); parts.pop();
      while (parts.length) { parents.add(parts.join('/')); parts.pop(); }
    }
    for (const path of parents) descendants.set(path, (descendants.get(path) || 0) + 1);
  }
  const exact = new Set(matching.flatMap(comparisonRowPaths));
  const filtered = comparisonAuthorMode(model) !== 'all';
  const rows = flat ? matching : !filtered && filter === 'all' && !query ? directoryRows
    : leafRows === null ? (filtered ? [] : directoryRows.filter(visible))
    : directoryRows.filter(row => comparisonRowPaths(row).some(path => exact.has(path) ||
      ((row.local?.kind === 'folder' || row.remote?.kind === 'folder' || row.local?.kind === 'submodule' || row.remote?.kind === 'submodule') && descendants.has(path))));
  return {rows, candidates, matching, descendants};
}
// Build folder relationships from the full comparison population BEFORE author,
// type or search filters. Thus changing those filters cannot broaden a parent.
function comparisonFolders(row) {
  const sides = [row.local, row.remote].filter(Boolean);
  const entries = [{relative_path:row.relative_path, kind:sides.some(side => ['folder','submodule'].includes(side.kind)) ? 'folder' : 'file'}, ...sides];
  return [...new Set(entries.map(entry => {
    const path = (entry.relative_path || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    return ['folder','submodule'].includes(entry.kind) ? path : path.slice(0, Math.max(0, path.lastIndexOf('/')));
  }))];
}
function comparisonFolderMatcher(rows, terms) {
  if (!terms.length) return () => true;
  const roots = terms.map(() => new Set()), owners = new Map();
  for (const row of rows) for (const folder of comparisonFolders(row)) {
    terms.forEach((term, index) => {
      const start = folder.indexOf(term.replace(/\/+$/, ''));
      if (start < 0) return;
      const end = folder.indexOf('/', start + term.replace(/\/+$/, '').length);
      roots[index].add(end < 0 ? folder : folder.slice(0, end));
    });
  }
  roots.forEach((paths,index) => { for (const path of paths) {
    if (!owners.has(path)) owners.set(path,new Set()); owners.get(path).add(index);
  }});
  const parents = terms.map(() => new Set());
  roots.forEach((paths,child) => { for (const path of paths) {
    const parts = path.split('/'); parts.pop();
    while (parts.length) {
      for (const parent of owners.get(parts.join('/')) || []) if (child !== parent) parents[child].add(parent);
      parts.pop();
    }
  }});
  // Explicit subpaths still narrow their parent when the child has no diff.
  terms.forEach((child, ci) => terms.forEach((parent, pi) => {
    if (ci !== pi && (child.startsWith(parent + '/') || child.includes('/' + parent + '/'))) parents[ci].add(pi);
  }));
  const reaches = (from, target, seen = new Set()) => {
    if (from === target) return true;
    if (seen.has(from)) return false; seen.add(from);
    return [...parents[from]].some(parent => reaches(parent,target,seen));
  };
  // Repeated keywords in contradictory directory orders are ambiguous. Keep
  // those groups independent; explicit relative paths disambiguate them.
  const cleanParents = parents.map((set,child) => new Set([...set].filter(parent => !reaches(parent,child))));
  const refined = new Set(cleanParents.flatMap(set => [...set]));
  const cache = new Map(), within = (path,root) => path === root || path.startsWith(root + '/');
  function effective(index) {
    if (cache.has(index)) return cache.get(index);
    const ancestors = [...cleanParents[index]].flatMap(effective);
    const paths = [...roots[index]].filter(path => !cleanParents[index].size || ancestors.some(root => within(path,root)));
    cache.set(index,paths); return paths;
  }
  const selectedRoots = terms.flatMap((_,index) => refined.has(index) ? [] : effective(index));
  return row => comparisonFolders(row).some(folder => selectedRoots.some(root => within(folder,root)));
}
function comparisonAuthorMode(model) {
  return model?.mode || (model?.selected ? 'touched' : 'all');
}
// Use both endpoint mainlines in the same symmetric comparison interval.
// First-parent membership excludes side branches; swapping endpoints must not
// hide ordinary commits in a linear older-to-newer comparison.
function comparisonIsDirectWitness(touch) {
  return touch.direct === true && !comparisonIsMergeWitness(touch)
    && !touch.parent_repository && !String(touch.kind || '').startsWith('parent-');
}
function comparisonBranchAuthorPaths(author) {
  return (author?.direct_paths || []).filter(path => (author.evidence?.[path] || []).some(comparisonIsDirectWitness));
}
// Same qualifying ordinary commits as Author changes, plus this author's own
// merges. A side-branch commit alone cannot widen the set. Parent pointer
// updates remain attributed to the pointer, not to the child's file contents.
function comparisonIsIntroducedWitness(touch) {
  return comparisonIsDirectWitness(touch) || comparisonIsMergeWitness(touch);
}
function comparisonIntroducedAuthorPaths(author) {
  return (author?.paths || []).filter(path => (author.evidence?.[path] || []).some(comparisonIsIntroducedWitness));
}
function comparisonChangeDescription(touch) {
  const merge = comparisonIsMergeWitness(touch);
  const structural = ['folder-submodule-conversion','merge-folder-submodule-conversion','unproven-structural-change'].includes(touch.kind);
  const before = touch.before_kind, after = touch.after_kind;
  let title, note = '';
  if (structural) {
    title = before === 'submodule' && after === 'folder' ? 'Submodule replaced with project folder'
      : before === 'folder' && after === 'submodule' ? 'Project folder replaced with submodule'
      : before === 'absent' && after === 'folder' ? 'Project folder added'
      : before === 'folder' && after === 'absent' ? 'Project folder removed'
      : 'Folder/submodule conversion';
    const action = {Added:'Added',Deleted:'Removed',Modified:'Changed',Typechange:'Replaced'}[touch.change] || 'Changed';
    note = touch.item_path && touch.item_path !== touch.witness_path ? `${action} as part of this folder change. Imported contents may have been written by other authors.` : 'Folder change recorded in this commit. Imported contents may have been written by other authors.';
    if (touch.kind === 'unproven-structural-change') note += ' The submodule change was recorded in a separate commit.';
  } else if (String(touch.kind || '').includes('submodule')) {
    title = before === 'absent' || touch.change === 'Added' ? 'Submodule added'
      : after === 'absent' || touch.change === 'Deleted' ? 'Submodule removed' : 'Submodule version changed';
    note = touch.parent_repository ? 'The parent merge brought in this item through a submodule revision change.'
      : 'This records the submodule reference; internal file authors are separate.';
  } else {
    title = {Added:'File added',Modified:'File modified',Deleted:'File deleted',Renamed:'File renamed',Copied:'File copied',Typechange:'File type changed'}[touch.change] || 'Recorded file change';
  }
  if (merge) { title += ' through merge'; if (!note) note = 'Brought in by this author’s merge, compared with its first parent.'; }
  return {title, note, structural};
}
// Source details are requested only for explicitly expanded merge witnesses.
// Reuse at most 64 results inside the existing immutable comparison model.
function comparisonIsMergeWitness(touch) {
  return touch.is_merge === true || ['merge','merge-submodule','parent-merge-submodule','merge-folder-submodule-conversion'].includes(touch.kind);
}
async function loadComparisonMergeSource(model, touch, invoke) {
  if (!comparisonIsMergeWitness(touch)) return null;
  const repositoryPath = touch.parent_repository || touch.repository_path;
  const relativePath = touch.witness_path || touch.path;
  if (!repositoryPath || !relativePath) throw new Error('The merge witness repository or path is unavailable. Reload this comparison.');
  const request = {repositoryPath, revision:touch.commit, relativePath};
  const key = JSON.stringify(request);
  const sources = model.mergeSources ||= new Map();
  if (!sources.has(key)) {
    const pending = Promise.resolve().then(() => invoke('comparison_merge_source',request)).then(data => {
      // Missing objects can arrive after an explicit fetch without changing the
      // merge SHA. Keep in-flight deduplication, but let reopened details retry.
      if (comparisonMergeSourceIncomplete(data) && sources.get(key) === pending) sources.delete(key);
      return data;
    });
    sources.set(key, pending);
    if (sources.size > 64) sources.delete(sources.keys().next().value);
    pending.catch(() => { if (sources.get(key) === pending) sources.delete(key); });
  }
  return sources.get(key);
}
function comparisonUsesIntroductions(model) {
  return ['introduced', 'merged'].includes(comparisonAuthorMode(model));
}
function comparisonMergeAuthorPaths(author) {
  return (author?.paths || []).filter(path => (author.evidence?.[path] || []).some(comparisonIsMergeWitness));
}
function comparisonMergeSourceIncomplete(data) {
  return Boolean(data?.incoming_history?.status && data.incoming_history.status !== 'complete')
    || (data?.sources || []).some(source => ['unavailable','limit','shallow'].includes(source.history?.status));
}
function comparisonMergeSourceChanges(data) {
  const history = data.incoming_history;
  const changes = [data.merge, ...(data.sources || []).map(source => source.history?.change),
    ...(history?.contributors || []).flatMap(author => author.examples || []), ...(history?.merges || []), ...(history?.structural_changes || [])];
  return [...new Map(changes.filter(Boolean).map(change => [change.revision, change])).values()];
}
function comparisonAuthorStrict(model) {
  return comparisonAuthorMode(model) === 'touched' && Boolean(model?.selected && model.directOnly);
}
// One local index per metadata response. Shared mode and expanded explanations
// reuse the existing history walk; neither starts another Git request.
function comparisonContributorIndex(authors) {
  const index = new Map();
  for (const author of authors) for (const path of author.paths || []) {
    if (!index.has(path)) index.set(path, new Map());
    index.get(path).set(author.key, author);
  }
  return index;
}
function comparisonAuthorContributors(row, model) {
  const index = model?.contributorsByPath || comparisonContributorIndex(model?.authors || []);
  const contributors = new Map();
  for (const path of comparisonRowPaths(row)) for (const [key, author] of index.get(path) || []) contributors.set(key, author);
  return [...contributors.values()];
}
function comparisonContributorEvidence(row, model) {
  return comparisonAuthorContributors(row, model).flatMap(author =>
    comparisonAuthorEvidence(row, {...model, mode:'touched', selected:author.key, directOnly:false})
      .map(touch => ({...touch, authorKey:author.key, authorName:author.name, authorEmail:author.email})));
}
function comparisonStructuralIndex(authors) {
  const index = new Map();
  for (const author of authors) for (const [path, touches] of Object.entries(author.evidence || {})) {
    const structural = touches.filter(touch => ['folder-submodule-conversion','unproven-structural-change'].includes(touch.kind) && touch.witness_path !== path)
      .map(touch => ({...touch, path:touch.witness_path, authorKey:author.key, authorName:author.name, authorEmail:author.email}));
    if (structural.length) index.set(path, [...(index.get(path) || []), ...structural]);
  }
  return index;
}
function comparisonStructuralEvidence(row, model) {
  const index = model?.structuralByPath || comparisonStructuralIndex(model?.authors || []);
  const seen = new Set();
  return comparisonRowPaths(row).flatMap(path => index.get(path) || []).filter(touch => {
    const key = JSON.stringify([touch.repository_path, touch.commit, touch.path]);
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
}
function comparisonEvidenceDiagnostic(row, model, touch) {
  // Explicitly expanded evidence only. No file contents, identities or remote
  // URLs; JSON escapes line breaks in paths so each diagnostic stays one line.
  return 'comparison_author_evidence: ' + JSON.stringify({mode:comparisonAuthorMode(model), surviving:comparisonAuthorStrict(model),
    left:model.context.leftRevision, right:model.context.rightRevision, item:row.relative_path, witness_path:touch.path || touch.witness_path || row.relative_path,
    repository_id:touch.repository_id || 'unavailable', side:touch.side || 'unavailable', kind:touch.kind || 'unavailable',
    commit:touch.commit, parent:touch.parent || null, date:touch.date || null, change:touch.change || null, first_parent:typeof touch.direct === 'boolean' ? touch.direct : null});
}
// Scope to the actual loaded comparison, before text/state/author filtering.
// No prefix guesses, repository scans, or additional requests while typing.
// Stable ordering lets the same folder reuse its own metadata, while another
// folder at the same SHAs gets a separate cache entry (including strict results).
function scopedComparisonAuthorContext(context, rows) {
  return context ? {...context, scopePaths:[...new Set(rows.flatMap(comparisonRowPaths))].sort()} : null;
}
// Counts are rows in the SAME normal-author population, after the view's path,
// search and state filters. Aliases/renames count once, never once per path.
function comparisonAuthorPartition(rows, model) {
  const author = model?.authors?.find(author => author.key === model.selected);
  const base = new Set(author?.paths || []);
  const result = model?.strictResult?.result;
  const own = new Set(result?.paths || []);
  const none = new Set(result?.no_contribution_paths || []);
  const partition = {total:0, shown:0, excluded:0, content:[], structural:new Map(), inconclusive:[], noContribution:[]};
  for (const row of rows) {
    const paths = comparisonRowPaths(row).filter(path => base.has(path));
    if (!paths.length) continue;
    partition.total++;
    const included = paths.some(path => own.has(path));
    const root = paths.map(path => result?.structural_paths?.[path]).find(Boolean);
    if (included && !root) { partition.content.push(row); partition.shown++; }
    else if (included && root) {
      if (!partition.structural.has(root)) partition.structural.set(root, []);
      partition.structural.get(root).push(row); partition.shown++;
    } else {
      partition.excluded++;
      const reason = paths.map(path => result?.ambiguous_paths?.[path]).find(Boolean);
      if (reason || !paths.some(path => none.has(path))) partition.inconclusive.push({row, reason:reason || 'This item has no analysis result. Retry with the updated application.'});
      else partition.noContribution.push({row, reason:'No surviving contribution from this author was found.'});
    }
  }
  return partition;
}
function comparisonAuthorEmptyMessage(model) {
  if (comparisonUsesIntroductions(model)) {
    if (model.introductionError) return 'Introduction history is incomplete or unavailable. No filtered results were applied; retry above.';
    if (!model.introductions) return 'Loading introduction history…';
    if (!model.selected) return comparisonAuthorMode(model) === 'merged' ? 'Choose an author under Merges only.' : 'Choose an author under Author changes + merges.';
    if (comparisonAuthorMode(model) === 'merged') return 'No compared items match this author’s own merges and the current filters.';
    return 'No compared items match this author’s commits or merges and the current filters.';
  }
  if (model?.error && comparisonAuthorMode(model) !== 'all') return 'Contributor history is unavailable. No filtered results were applied; retry above.';
  if (model?.authors === null && comparisonAuthorMode(model) !== 'all') return 'Loading contributor history…';
  if (comparisonAuthorMode(model) === 'shared') {
    return 'No compared items match Shared files and the current filters.';
  }
  if (comparisonAuthorMode(model) === 'direct' && model?.authors?.some(author => author.key === model.selected && (!Array.isArray(author.direct_paths) || !author.evidence))) {
    return 'Direct-commit history is unavailable in this result. Reload the comparison with the updated application.';
  }
  if (comparisonAuthorMode(model) === 'direct') return 'No matching non-merge author changes on the compared mainlines. Commits reached only through merged side branches are excluded.';
  if (comparisonAuthorStrict(model)) {
    if (model.strictResult?.error) return 'Surviving-contribution analysis could not finish. No results were applied; see the error above.';
    if (!model.strictResult?.result || model.strictResult?.pending) return 'Checking surviving contributions…';
  }
  return 'No changed files match this filter';
}
function comparisonAuthorDiagnostic(model, totalRows, shownRows, otherFilterActive) {
  const mode = comparisonAuthorMode(model);
  if (mode === 'all') return '';
  const strict = comparisonAuthorStrict(model);
  const result = model.strictResult;
  const phase = comparisonUsesIntroductions(model) ? (model.introductionError ? 'error' : model.introductionPending ? 'pending' : model.introductions ? 'complete' : 'not-started')
    : strict ? (result?.error ? 'error' : result?.pending ? 'pending' : result?.result ? 'complete' : 'not-started')
    : model.error ? 'error' : model.pending ? 'pending' : model.authors ? 'complete' : 'not-started';
  // Compare the same recorded identity and immutable scope across both modes.
  // A missing result stays unknown; never patch the displayed rows to hide it.
  const historyIndex = model.authors?.findIndex(author => author.key === model.selected) ?? -1;
  const historyAuthor = historyIndex >= 0 ? model.authors[historyIndex] : null;
  const integrationAuthor = model.introductions?.find(author => author.key === model.selected);
  const integrationPaths = model.introductions ? new Set(comparisonIntroducedAuthorPaths(integrationAuthor)) : null;
  const missing = model.authors && integrationPaths ? comparisonBranchAuthorPaths(historyAuthor).filter(path => !integrationPaths.has(path)).length : -1;
  // Counts and immutable revisions only; never log names, emails or search text.
  return `comparison_author_display: mode=${strict ? 'strict' : ['shared','introduced','direct','merged'].includes(mode) ? mode : 'normal'} phase=${phase} left=${model.context.leftRevision} right=${model.context.rightRevision} author_index=${mode === 'shared' ? -1 : (comparisonUsesIntroductions(model) ? model.introductions : model.authors)?.findIndex(author => author.key === model.selected) ?? -1} total_rows=${totalRows} matched_paths=${model.paths?.size ?? 0} shown_rows=${shownRows} inconclusive=${strict ? Object.keys(result?.result?.ambiguous_paths || {}).length : 0} other_filter=${Boolean(otherFilterActive)} scope_paths=${model.context.scopePaths?.length ?? -1} history_author_index=${historyIndex} history_paths=${historyAuthor?.paths?.length ?? -1} direct_paths=${historyAuthor?.direct_paths?.length ?? -1} integrated_paths=${integrationPaths?.size ?? -1} integration_missing_history_paths=${missing} direct_side=both branch_paths=${historyAuthor ? comparisonBranchAuthorPaths(historyAuthor).length : -1}`;
}
function comparisonAuthorEvidence(row, model) {
  const author = (comparisonUsesIntroductions(model) ? model?.introductions : model?.authors)?.find(item => item.key === model.selected);
  if (!author) return [];
  const seen = new Set();
  return [row.relative_path, row.local?.relative_path, row.remote?.relative_path].filter(Boolean)
    .flatMap(path => ((comparisonAuthorStrict(model) ? model.strictResult?.result?.evidence : author.evidence)?.[path] || [])
      .filter(touch => comparisonAuthorMode(model) !== 'direct' || comparisonIsDirectWitness(touch))
      .filter(touch => comparisonAuthorMode(model) !== 'introduced' || comparisonIsIntroducedWitness(touch))
      .filter(touch => comparisonAuthorMode(model) !== 'merged' || comparisonIsMergeWitness(touch))
      .filter(touch => comparisonUsesIntroductions(model) || comparisonAuthorMode(model) === 'direct' || comparisonAuthorStrict(model) || !['folder-submodule-conversion','unproven-structural-change'].includes(touch.kind) || touch.witness_path === path)
      .map(touch => ({...touch, item_path:path, path:touch.witness_path || path})))
    .filter(touch => {
      const key = `${touch.parent_repository || ''}:${touch.path}:${touch.commit}:${touch.kind || ''}`;
      if (seen.has(key)) return false;
      seen.add(key); return true;
    });
}
// Keep parent attribution only for the exact gitlink pair used to enter the
// child comparison. Changing refs drops it; reversing swaps BOTH pairs.
function comparisonParentContext(source, left, right) {
  if (!source) return null;
  const { childLeft, childRight, ...parent } = source;
  if (left === childLeft && right === childRight) return parent;
  if (left === childRight && right === childLeft) return {...parent, leftRevision:parent.rightRevision, rightRevision:parent.leftRevision};
  return null;
}
function workspaceComparisonAuthorContext(result) {
  if (!result?.repository_path || !result.local_revision || !result.remote_revision) return null;
  return {
    repositoryPath: result.repository_path,
    leftRevision: result.local_revision,
    rightRevision: result.remote_revision,
    comparisonPaths: [...new Set((result.rows || []).flatMap(row =>
      [row.relative_path, row.local?.relative_path, row.remote?.relative_path].filter(Boolean)))].sort(),
  };
}
if (typeof module !== 'undefined' && module.exports) module.exports = { comparisonIsDirectWitness, comparisonIsIntroducedWitness, comparisonIntroducedAuthorPaths, comparisonChangeDescription, comparisonMergeSourceIncomplete, comparisonMergeSourceChanges, comparisonUsesIntroductions, comparisonMergeAuthorPaths, comparisonIsMergeWitness, loadComparisonMergeSource, comparisonBranchAuthorPaths, createComparisonAuthorCache, loadComparisonLeafScope, comparisonViewRows, comparisonAuthorMatches, comparisonAuthorPartition, comparisonRowPaths, scopedComparisonAuthorContext, comparisonAuthorMode, comparisonAuthorStrict, comparisonAuthorContributors, comparisonContributorEvidence, comparisonStructuralEvidence, comparisonEvidenceDiagnostic, comparisonAuthorEmptyMessage, comparisonAuthorDiagnostic, comparisonAuthorEvidence, comparisonParentContext, workspaceComparisonAuthorContext };
