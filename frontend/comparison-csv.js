// Export the rendered List population, never run a second comparison/history query.
(function (root) {
  const authors = typeof module !== 'undefined' && module.exports ? require('./comparison-authors.js') : root;
  const headers = ['Path', 'Change', 'Left path', 'Right path', 'Left type', 'Right type',
    'Left submodule commit', 'Right submodule commit', 'Contributors in comparison history',
    'Match reason', 'Evidence commits', 'Repository', 'Compared folder', 'Left snapshot', 'Right snapshot',
    'Author filter', 'Folder keywords (any match)', 'Text filter', 'Change type filter', 'History metadata', 'Exported at (UTC)'];
  const modeName = mode => ({all:'All differences',direct:'Author changes',touched:'Author changes',introduced:'Author changes + merges',shared:'Shared files'})[mode] || 'All differences';
  const label = author => author ? `${author.name || author.email || author.key || ''}${author.name && author.email ? ` <${author.email}>` : ''}` : '';
  const statusName = status => ({'local-only':'Left only','remote-only':'Right only','modified':'Modified','type-changed':'Type changed','same':'Same'})[status] || status || '';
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
    if (authors.comparisonAuthorMode(model) === 'introduced') return model.introductionError ? 'Unavailable' : model.introductionPending ? 'Loading' : model.introductions ? 'Loaded' : 'Not loaded';
    return model.error ? 'Unavailable' : model.pending ? 'Loading' : model.authors ? 'Loaded' : 'Not loaded';
  }
  function ready(report) {
    if (!report?.rows?.length) return false;
    const mode = authors.comparisonAuthorMode(report.model);
    if (mode === 'all') return true;
    return historyStatus(report.model) === 'Loaded' && (mode === 'shared' || !!report.model?.selected);
  }
  function* records(report) {
    const model = report.model, mode = authors.comparisonAuthorMode(model);
    const selected = (mode === 'introduced' ? model?.introductions : model?.authors)?.find(a => a.key === model.selected);
    const authorFilter = modeName(mode) + (selected ? `: ${label(selected)}` : '');
    const exportedAt = report.exportedAt || new Date().toISOString();
    const contributorState = historyStatus(model ? {...model, mode:'all'} : null);
    const metadata = mode === 'introduced' && contributorState !== 'Loaded'
      ? `Merge history: ${historyStatus(model)}; file contributor history: ${contributorState}` : historyStatus(model);
    yield '\ufeffsep=,'; yield headers.map(cell).join(',');
    for (const row of report.rows) {
      const contributors = authors.comparisonAuthorContributors(row, model);
      const evidence = ['direct','touched','introduced'].includes(mode) ? authors.comparisonAuthorEvidence(row, model)
        : authors.comparisonContributorEvidence(row, model);
      const reason = mode === 'direct' || mode === 'touched' ? 'Recorded non-merge change on a compared mainline'
        : mode === 'shared' ? 'Touched by at least two recorded authors'
        : mode === 'introduced' ? [...new Set(evidence.map(e => ({
          commit:e.direct === false ? 'Own non-merge commit from merged side history' : e.direct === true ? 'Recorded non-merge change on a compared mainline' : 'Recorded non-merge change', merge:'Own merge: result versus first parent',
          'submodule-update':'Submodule revision update', 'merge-submodule':'Own merge updated submodule revision',
          'parent-submodule-update':'Parent revision update brought in this item', 'parent-merge-submodule':'Own parent merge brought in this item',
          'folder-submodule-conversion':'Folder/submodule conversion; individual edits unproven',
          'merge-folder-submodule-conversion':'Merge brought in folder/submodule conversion',
          'unproven-structural-change':'Structural transition; individual edits unproven',
        })[e.kind] || 'Recorded history change'))].join('; ') : 'Item in the displayed comparison';
      const values = [row.relative_path || row.name, statusName(row.status), row.local?.relative_path || (row.local ? row.relative_path : ''),
        row.remote?.relative_path || (row.remote ? row.relative_path : ''), row.local?.kind || 'Absent', row.remote?.kind || 'Absent',
        row.local?.kind === 'submodule' ? row.local.revision : '', row.remote?.kind === 'submodule' ? row.remote.revision : '',
        contributors.map(label).join('; '), reason,
        [...new Set(evidence.map(e => `${e.parent_repository || e.repository_path || report.repository} | ${e.commit} | ${e.kind || e.change || 'change'}`))].join('; '),
        report.repository, report.path || '/', report.left, report.right, authorFilter,
        (report.folderTerms || []).join(' | '), report.query || '', report.changeFilter === 'all' ? 'Any change type' : statusName(report.changeFilter),
        metadata, exportedAt];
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
  function controller(button, {save, success, cancel, failure, prepare}) {
    let current = null, busy = false;
    const sync = () => { button.disabled = busy || !ready(current); };
    button.addEventListener('click', async () => {
      if (busy) return;
      try { prepare?.(current); } catch (error) { failure(error); return; }
      if (!ready(current)) return;
      // Build before opening the dialog. Later navigation/filter changes cannot
      // mix a new row population or new refs into the file being saved.
      const report = {...current, model:current.model ? {...current.model} : null}, count = current.rows.length;
      busy = true; sync(); button.setAttribute('aria-busy','true');
      try {
        const csv = await buildAsync(report);
        const path = await save(csv);
        if (path) success(path,count); else cancel();
      } catch (error) { failure(error); }
      finally { busy = false; button.removeAttribute('aria-busy'); sync(); }
    });
    return {set(report, visible) {
      current = visible ? report : null;
      button.hidden = !visible;
      button.title = ready(report) ? `Export ${report.rows.length} displayed items to CSV for Excel · active filters included`
        : 'Export the filtered List after comparison and selected author analysis finish';
      sync();
    }};
  }
  const api = {build,buildAsync,ready,controller};
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.ComparisonCsv = api;
})(globalThis);
