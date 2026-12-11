// Export the rendered List population. Item history enrichment never changes it.
(function (root) {
  const authors = typeof module !== 'undefined' && module.exports ? require('./comparison-authors.js') : root;
  const headers = ['Path', 'Change', 'Old path', 'New path', 'Old type', 'New type',
    'Old commit', 'New commit', 'Contributors',
    'Included because', 'Evidence commits', 'Repository', 'Folder scope', 'Compared old commit', 'Compared new commit',
    'Author filter', 'Folder filters', 'Search', 'Change filter', 'Exported at (UTC)', 'Item commit details'];
  const modeName = mode => ({all:'Any author',direct:'Author changes',touched:'Author changes',introduced:'Author changes + merges',merged:'Merges only',shared:'Shared files'})[mode] || 'Any author';
  const label = author => author ? `${author.name || author.email || author.key || ''}${author.name && author.email ? ` <${author.email}>` : ''}` : '';
  const statusName = status => ({'local-only':'Deleted','remote-only':'Added','modified':'Modified','type-changed':'Type changed','same':'Same'})[status] || status || '';
  function cell(value) {
    let text = String(value ?? '');
    // Quoting alone does not prevent spreadsheet formulas. Numeric-looking IDs
    // are text too, so Excel cannot round a long all-digit Git object ID.
    if (/^[\s\u0000-\u001f\ufeff]*[=+\-@]/u.test(text) || /^[\t\r\n]/.test(text)
      || /^\d+(?:\.\d+)?(?:e[+\-]?\d+)?$/i.test(text)) text = "'" + text;
    return '"' + text.replace(/"/g, '""') + '"';
  }
  function historyStatus(model) {
    if (!model) return 'Not loaded';
    if (authors.comparisonUsesIntroductions(model)) return model.introductionError ? 'Unavailable' : model.introductionPending ? 'Loading' : model.introductions ? 'Loaded' : 'Not loaded';
    return model.error ? 'Unavailable' : model.pending ? 'Loading' : model.authors ? 'Loaded' : 'Not loaded';
  }
  function ready(report) {
    if (!report?.rows?.length) return false;
    const mode = authors.comparisonAuthorMode(report.model);
    if (mode === 'all') return true;
    return historyStatus(report.model) === 'Loaded' && (mode === 'shared' || !!report.model?.selected);
  }
  const itemCommit = (entry, info) => !entry ? 'Absent' : entry.kind === 'submodule' ? entry.revision || info?.commit || 'Unavailable'
    : info?.commit || (info?.note?.startsWith('Working tree') ? 'Uncommitted' : entry.kind === 'folder' ? 'N/A' : 'Unavailable');
  const itemPath = (row, side) => row[side] ? row[side].relative_path || row.relative_path : null;
  function metadataRequest(report) {
    return {repositoryPath:report.repository,
      oldRevision:/^[a-f0-9]{40}$/i.test(report.left || '') ? report.left : null,
      newRevision:/^[a-f0-9]{40}$/i.test(report.right || '') ? report.right : null,
      items:report.rows.map(row => ({old_path:itemPath(row,'local'),new_path:itemPath(row,'remote')}))};
  }
  function withMetadata(report, items) {
    if (!Array.isArray(items) || items.length !== report.rows.length) throw new Error('Item commit metadata does not match the captured comparison');
    return {...report, itemCommits:items};
  }
  function downloadSources(report) {
    if (!ready(report) || !/^[a-f0-9]{40}$/i.test(report.left || '') || !/^[a-f0-9]{40}$/i.test(report.right || '')) return null;
    return ['local','remote'].map((side,index) => ({kind:'selected-revision',repository_path:report.repository,
      revision:index ? report.right : report.left, paths:[...new Set(report.rows.map(row => itemPath(row,side)).filter(Boolean))]}));
  }
  function* records(report) {
    const model = report.model, mode = authors.comparisonAuthorMode(model);
    const selected = (authors.comparisonUsesIntroductions(model) ? model?.introductions : model?.authors)?.find(a => a.key === model.selected);
    const authorFilter = modeName(mode) + (selected ? `: ${label(selected)}` : '');
    const exportedAt = report.exportedAt || new Date().toISOString();
    const contributorState = historyStatus(model ? {...model, mode:'all'} : null);
    yield '\ufeffsep=,'; yield headers.map(cell).join(',');
    for (const [index,row] of report.rows.entries()) {
      const item = report.itemCommits?.[index];
      const contributors = row.status === 'same' ? [] : authors.comparisonAuthorContributors(row, model);
      const evidence = row.status === 'same' ? [] : ['direct','touched','introduced','merged'].includes(mode) ? authors.comparisonAuthorEvidence(row, model)
        : authors.comparisonContributorEvidence(row, model);
      const reason = ['direct','touched','introduced','merged'].includes(mode)
        ? [...new Set(evidence.map(e => { const d = authors.comparisonChangeDescription(e); return d.title + (d.note ? '. ' + d.note : ''); }))].join('; ')
        : mode === 'shared' ? 'Touched by at least two recorded authors' : row.status === 'same' ? 'Identical in the compared versions' : 'Compared versions differ';
      const values = [row.relative_path || row.name, statusName(row.status), row.local?.relative_path || (row.local ? row.relative_path : ''),
        row.remote?.relative_path || (row.remote ? row.relative_path : ''), row.local?.kind || 'Absent', row.remote?.kind || 'Absent',
        itemCommit(row.local,item?.old), itemCommit(row.remote,item?.new),
        contributors.map(label).join('; ') || (row.status === 'same' ? 'N/A (identical)' : contributorState === 'Loaded' ? 'Not identified' : contributorState), reason,
        [...new Set(evidence.map(e => { const repository = e.parent_repository || e.repository_path; return e.commit + (e.date ? ` · ${e.date}` : '') + (repository && repository !== report.repository ? ` (${repository})` : ''); }))].join('; '),
        report.repository, report.path || '/', report.left, report.right, authorFilter,
        (report.folderTerms || []).join('; '), report.query || '', report.changeFilter === 'all' ? 'All differences' : report.changeFilter === 'all-files' ? 'All files' : statusName(report.changeFilter),
        exportedAt, `Old: ${item?.old?.note || (!row.local ? 'Absent' : row.local.kind === 'submodule' ? 'Recorded submodule revision' : 'Not analyzed')} · New: ${item?.new?.note || (!row.remote ? 'Absent' : row.remote.kind === 'submodule' ? 'Recorded submodule revision' : 'Not analyzed')}`];
      yield values.map(cell).join(',');
    }
  }
  function build(report) { return [...records(report)].join('\r\n') + '\r\n'; }
  async function buildAsync(report, yieldUI = () => new Promise(resolve => setTimeout(resolve, 0))) {
    const lines = [];
    for (const line of records(report)) {
      lines.push(line);
      if (lines.length % 500 === 0) await yieldUI();
    }
    return lines.join('\r\n') + '\r\n';
  }
  function controller(button, {save, success, cancel, failure, prepare, enrich}) {
    let current = null, busy = false;
    const sync = () => { button.disabled = busy || !ready(current); };
    const snapshot = () => {
      prepare?.(current);
      return ready(current) ? {...current, rows:[...current.rows], model:current.model ? {...current.model} : null,
        folderTerms:[...(current.folderTerms || [])]} : null;
    };
    button.addEventListener('click', async () => {
      if (busy) return;
      let captured;
      try { captured = snapshot(); } catch (error) { failure(error); return; }
      if (!captured) return;
      // Build before opening the dialog. Later navigation/filter changes cannot
      // mix a new row population or new refs into the file being saved.
      const count = captured.rows.length;
      busy = true; sync(); button.setAttribute('aria-busy','true');
      try {
        const report = enrich ? await enrich(captured) : captured;
        const csv = await buildAsync(report);
        const path = await save(csv);
        if (path) success(path,count); else cancel();
      } catch (error) { failure(error); }
      finally { busy = false; button.removeAttribute('aria-busy'); sync(); }
    });
    return {snapshot, set(report, visible) {
      current = visible ? report : null;
      button.hidden = !visible;
      button.title = ready(report) ? `Export ${report.rows.length} displayed items to CSV for Excel · active filters included`
        : 'Export the filtered List after comparison and selected author analysis finish';
      sync();
    }};
  }
  const api = {build,buildAsync,ready,controller,metadataRequest,withMetadata,downloadSources};
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.ComparisonCsv = api;
})(globalThis);
