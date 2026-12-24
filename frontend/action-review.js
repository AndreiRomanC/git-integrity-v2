// Read-only views shared by App actions. No repository reads until the user opens a check.
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined') module.exports = api;
  else root.ActionReview = api;
})(globalThis, function () {
  'use strict';
  const titles = {
    health: 'Workspace health', versions: 'Review submodule versions',
    unpublished: 'Find unpublished work', publish: 'Pre-push check',
  };
  const labels = {
    ahead: 'Ahead', local: 'Local tip', tracked: 'No outgoing', reachable: 'In remote history',
    same: 'Same', different: 'Different', unknown: 'Unverified', conflict: 'Conflict',
    untracked: 'Untracked', added: 'Added', deleted: 'Deleted', modified: 'Modified', renamed: 'Renamed',
    operation: 'In progress', lock: 'Check lock', outgoing: 'Outgoing',
  };
  const tone = kind => ['lock', 'conflict'].includes(kind) ? 'danger' :
    ['unknown', 'operation', 'local'].includes(kind) ? 'warning' :
    ['same', 'tracked', 'reachable'].includes(kind) ? 'quiet' : 'accent';

  function describe(kind, rows) {
    const count = (...kinds) => rows.filter(row => kinds.includes(row.kind)).length;
    const uncertain = count('unknown', 'conflict');
    if (kind === 'versions') return {
      summary: `${count('different')} different · ${count('same')} matching · ${uncertain} unverified`,
      scope: 'Parent index → checked-out commit, including nested submodules. Local file edits are outside this check.',
      empty: 'No submodules recorded in the index.',
    };
    if (kind === 'unpublished') return {
      summary: `${count('ahead')} checkout${count('ahead') === 1 ? '' : 's'} ahead of upstream · ${count('local')} local tip${count('local') === 1 ? '' : 's'} · ${uncertain} unverified`,
      scope: 'Checked-out branches and detached HEADs only. Uses local remote-tracking refs. Fetch to refresh them.',
      empty: 'No checkouts could be inspected.',
    };
    const conflicts = count('conflict');
    return {
      summary: (count('unknown') ? 'Incomplete check' : `${rows.length - count('lock', 'operation')} changed · ${conflicts} conflict${conflicts === 1 ? '' : 's'}`) +
        (count('operation') ? ' · Operation in progress' : '') + (count('lock') ? ' · Index locked' : ''),
      scope: count('lock') ? 'The index lock may belong to a running Git process. It was left in place.' :
        'Current working tree, index and operations. Changes inside submodules are summarized at their paths.',
      empty: 'No local changes, pending operations or index lock detected.',
    };
  }

  async function prePush(invoke, repositoryPath, branch, remote, current) {
    const args = { repositoryPath, branch, remote };
    const info = await invoke('publish_status', args);
    if (!current()) return;
    const rows = info.commits.map(c => ({ kind: 'outgoing', path: c.subject, head: c.id, detail: `${c.author} · ${c.date}` }));
    const destination = info.remote_branch_exists ? `${info.ahead} ahead · ${info.behind} behind` : 'No local tracking ref for destination';
    const report = {
      rows, summary: `${branch} → ${info.remote_branch} · ${destination}`,
      scope: `${info.outgoing_count} commit${info.outgoing_count === 1 ? '' : 's'} absent from known branches on ${remote}` +
        (info.outgoing_count > rows.length ? ` (showing ${rows.length})` : '') +
        '. Local check only. Server availability of submodule commits is unverified.',
      empty: 'No additional commits to transfer according to local refs.',
    };
    if (info.outgoing_count) {
      try {
        report.risks = await invoke('submodule_publish_risks', { ...args, uptoCommit: '' });
      } catch (error) {
        report.warning = `Submodule check incomplete · ${error}`;
      }
    }
    return report;
  }

  function review({ kind, repositoryPath, branch, upstream, invoke, esc, risksHtml, current }) {
    const dialog = document.createElement('dialog');
    dialog.className = 'action-review';
    dialog.setAttribute('aria-label', titles[kind]);
    dialog.innerHTML = `<header><div><h2>${titles[kind]}</h2><code title="${esc(repositoryPath)}">${esc(repositoryPath)}</code></div>
      <button type="button" class="command-close" aria-label="Close report">×</button></header>
      <div class="review-controls"><select aria-label="Publish remote" hidden></select>
        <input aria-label="Filter results" type="search" placeholder="Filter results…" hidden></div>
      <div class="review-summary" role="status"></div><p></p><div class="review-list"></div>`;
    const select = dialog.querySelector('select'), filter = dialog.querySelector('input');
    const summary = dialog.querySelector('.review-summary'), scope = dialog.querySelector('p');
    const list = dialog.querySelector('.review-list');
    let report, limit, request = 0;
    const sha = value => `<code title="${esc(value)}">${esc(value.slice(0, 10))}</code>`;
    function paint() {
      const q = filter.value.trim().toLowerCase();
      const matches = q ? report.rows.filter(r =>
        [r.path, r.head, r.recorded, r.detail, labels[r.kind]].join(' ').toLowerCase().includes(q) ||
        r.commits?.some(c => `${c.id} ${c.subject} ${c.author}`.toLowerCase().includes(q))) : report.rows;
      const warnings = report.warning ? `<p class="review-warning">${esc(report.warning)}</p>` :
        report.risks?.length ? risksHtml(report.risks) : '';
      list.innerHTML = warnings + (matches.slice(0, limit).map(row => {
        const path = row.path === '.' ? 'Repository root' : row.path;
        const commits = row.recorded ? `Index ${sha(row.recorded)} → HEAD ${row.head ? sha(row.head) : '—'}` :
          row.head ? sha(row.head) : '';
        const preview = row.commits?.length ? `<details ${q ? 'open' : ''}>
          <summary>Commit preview · ${row.commits.length} (up to 50)</summary>
          ${row.commits.map(c => `<div>${sha(c.id)} ${esc(c.subject)} · ${esc(c.author)}</div>`).join('')}
        </details>` : '';
        return `<div class="review-row"><div><strong title="${esc(path)}">${esc(path)}</strong>
          <span>${commits}${commits && row.detail ? ' · ' : ''}${esc(row.detail)}</span>${preview}</div>
          <span class="review-state ${tone(row.kind)}">${esc(labels[row.kind] || 'Unverified')}</span></div>`;
      }).join('') || `<div class="console-empty">${q ? 'No matching results.' : esc(report.empty)}</div>`) +
      (matches.length > limit ? `<button type="button">Show more · ${matches.length - limit} remaining</button>` : '');
    }
    async function load() {
      const mine = ++request;
      const active = () => mine === request && dialog.open && current();
      summary.textContent = 'Checking local repository…';
      scope.textContent = '';
      list.replaceChildren();
      dialog.style.height = '';
      filter.hidden = true;
      filter.value = '';
      limit = 100;
      try {
        if (!invoke) throw new Error('Open a local repository in the desktop app to run this check.');
        let result;
        if (kind === 'publish') {
          if (!select.options.length) {
            const remotes = await invoke('list_remotes', { repositoryPath });
            if (!active()) return;
            if (!remotes.length) throw new Error('No remote configured for this repository.');
            for (const {name} of remotes) select.add(new Option(name, name));
            select.value = (remotes.find(r => upstream?.startsWith(r.name + '/')) ||
              remotes.find(r => r.name === 'origin') || remotes[0]).name;
            select.hidden = remotes.length < 2;
          }
          result = await prePush(invoke, repositoryPath, branch, select.value, active);
        } else {
          const rows = await invoke('review_workspace', { repositoryPath, kind });
          if (!active()) return;
          const priority = { danger: 0, warning: 1, accent: 2, quiet: 3 };
          rows.sort((a, b) => priority[tone(a.kind)] - priority[tone(b.kind)]);
          result = { ...describe(kind, rows), rows };
        }
        if (!active()) return;
        report = result;
        summary.textContent = report.summary;
        scope.textContent = report.scope;
        filter.hidden = !report.rows.length;
        paint();
        // Keep the search field stationary while the list narrows.
        if (result.rows.length) dialog.style.height = dialog.getBoundingClientRect().height + 'px';
      } catch (error) {
        if (active()) summary.textContent = `Check unavailable · ${error}`;
      } finally {
        if (dialog.open && !current()) dialog.close();
      }
    }
    dialog.querySelector('button').onclick = () => dialog.close();
    dialog.onclose = () => dialog.remove();
    filter.oninput = () => { limit = 100; paint(); list.scrollTop = 0; };
    select.onchange = load;
    list.onclick = e => { if (e.target.closest('button')) { limit += 100; paint(); } };
    document.body.append(dialog);
    dialog.showModal();
    return load();
  }

  function chooseBranch({ graph, baseRef, merge, run }) {
    const options = graph.branches.filter(b => !b.current && (b.remote || b.name !== graph.currentBranch));
    const dialog = document.createElement('dialog');
    dialog.className = 'action-branch';
    const title = merge ? 'Pre-merge check' : 'Find shared base';
    dialog.setAttribute('aria-label', title);
    dialog.innerHTML = `<form method="dialog"><h2>${title}</h2><p></p>
      <label>${merge ? 'Incoming branch' : 'Compare HEAD with'}<select></select></label>
      <footer><button value="cancel">Cancel</button><button class="primary" value="check">${merge ? 'Preview merge' : 'Find base'}</button></footer></form>`;
    const select = dialog.querySelector('select');
    const current = graph.headDetached ? 'Detached HEAD' : graph.currentBranch;
    dialog.querySelector('p').textContent = merge ? `Preview changes to ${current} without merging.` : `Current checkout · ${current}`;
    for (const b of options) {
      const ref = `refs/${b.remote ? 'remotes' : 'heads'}/${b.name}`;
      select.add(new Option(b.name + (b.remote ? '  ·  remote' : ''), ref, false, b.name === baseRef));
    }
    dialog.onclose = () => {
      dialog.remove();
      if (dialog.returnValue === 'check' && select.value) run(select.value);
    };
    document.body.append(dialog);
    dialog.showModal();
    select.focus();
  }

  // All four passes are opt-in. Never queue another scan after closing the
  // dialog, changing the project or detecting a HEAD/index change.
  const probes = {
    libgit2: ['Full status · libgit2', 'Same query as Project Explorer'],
    git: ['Full status · Git', 'Installed Git with optional index writes disabled'],
    no_submodules: ['Skip submodules', 'libgit2 · files in this repository only'],
    no_untracked: ['Skip untracked files', 'libgit2 · submodules keep their own rules'],
  };
  const problem = {
    busy: 'Another Git operation is active. Try again later.',
    invalid_root: 'Choose the root of a checked-out Git repository.',
    unavailable: 'Cannot read this repository.',
    changed: 'The checkout or index changed. Run again when the project is idle.',
    git_unavailable: 'Git could not start', git_failed: 'Git failed',
    git_timeout: 'Git timed out', git_format: 'Unexpected Git output', git_warning: 'Git reported a warning',
    libgit2_failed: 'libgit2 failed', interrupted: 'Check interrupted',
  };

  function probeOrder(first) {
    return [first, ...Object.keys(probes).filter(key => key !== first)];
  }

  async function measureStatus({ repositoryPath, preOpen, first, invoke, current, log, update }) {
    const runId = Date.now();
    const results = {};
    let snapshot, outcome = 'complete';
    for (const [index, probe] of probeOrder(first).entries()) {
      if (!current()) { outcome = 'stopped'; break; }
      const step = index + 1;
      update(probe, step);
      let sample;
      try {
        sample = await invoke('diagnose_repository_performance', { repositoryPath, preOpen, runId, step, probe });
      } catch {
        sample = { result: 'interrupted', logged: false };
      }
      results[probe] = sample;
      update(probe, step, sample);
      if (['busy', 'invalid_root', 'unavailable', 'changed', 'interrupted'].includes(sample.result)) {
        outcome = sample.result;
        break;
      }
      if (snapshot && snapshot !== sample.snapshot) { outcome = 'changed'; break; }
      snapshot = sample.snapshot;
      if (sample.result !== 'ok') outcome = 'incomplete';
    }
    const { libgit2, git } = results;
    const comparison = outcome === 'changed' || libgit2?.result !== 'ok' || git?.result !== 'ok' ||
      !libgit2.signature || !git.signature ? 'unknown' :
      libgit2.signature === git.signature ? 'match' : 'different';
    const samples = Object.values(results);
    const logged = !!samples.length && samples.every(sample => sample.logged);
    log(`status_diagnostic: run=${runId} phase=end first=${first} steps=${samples.length} result=${outcome} full_status=${comparison}`, Date.now() - runId);
    return { outcome, comparison, logged };
  }

  function diagnose({ repositoryPath, preOpen, invoke, current, log }) {
    const dialog = document.createElement('dialog');
    dialog.className = 'action-review status-diagnostic';
    dialog.setAttribute('aria-label', 'Diagnose repository performance');
    dialog.innerHTML = `<header><div><h2>Diagnose repository performance</h2><code></code></div>
      <button type="button" class="command-close" aria-label="Close and skip remaining checks">×</button></header>
      <div class="review-controls"><label>Run first <select>${Object.entries(probes).map(([id, [title]]) =>
        `<option value="${id}">${title}</option>`).join('')}</select></label>
        <span>${preOpen ? 'Before opening' : 'Already open'}</span></div>
      <div class="review-summary" role="status">Four read-only checks · one at a time</div>
      <p>Later checks may benefit from cached files. For a fair comparison, change the first check in a separate session before opening the project.</p>
      <div class="review-list"></div>
      <footer><div><span>Results go to git-integrity-perf.log</span>
        <button type="button" class="diagnostic-logs" hidden>Open log folder</button></div>
        <button type="button" class="primary">Run checks</button></footer>`;
    const path = dialog.querySelector('code');
    path.title = path.textContent = repositoryPath;
    const first = dialog.querySelector('select'), summary = dialog.querySelector('.review-summary');
    const list = dialog.querySelector('.review-list'), run = dialog.querySelector('footer .primary');
    const note = dialog.querySelector('footer span');
    const folder = dialog.querySelector('.diagnostic-logs');
    folder.onclick = async () => {
      folder.disabled = true;
      try { await invoke('settings_open_logs'); }
      catch { note.textContent = 'See the log path in Settings → Diagnostics.'; }
      finally { folder.disabled = false; }
    };
    const showOrder = () => {
      list.innerHTML = probeOrder(first.value).map((id, i) => `<div class="review-row" data-probe="${id}">
        <div><strong>${i + 1}. ${probes[id][0]}</strong><span>${probes[id][1]}</span></div>
        <span class="review-state quiet">—</span></div>`).join('');
    };
    let running = false, stop = false, timer;
    function update(probe, step, sample) {
      clearInterval(timer);
      if (!dialog.open) return;
      const row = list.querySelector(`[data-probe="${probe}"]`);
      const value = row.querySelector('.review-state');
      if (!sample) {
        const start = Date.now();
        summary.textContent = `Checking ${step} of 4 · ${probes[probe][0]}`;
        value.className = 'review-state';
        value.textContent = 'Running…';
        timer = setInterval(() => { value.textContent = `${Math.floor((Date.now() - start) / 1000)} s…`; }, 1000);
        return;
      }
      if (sample.result !== 'ok') {
        value.className = 'review-state warning';
        value.textContent = problem[sample.result] || 'Unavailable';
        if (sample.query_ms) value.textContent += ` · ${(sample.query_ms / 1000).toFixed(2)} s`;
        return;
      }
      value.textContent = sample.query_ms >= 1000 ? `${(sample.query_ms / 1000).toFixed(2)} s` : `${sample.query_ms.toFixed(1)} ms`;
      row.querySelector('div span').textContent = `${sample.changes} change${sample.changes === 1 ? '' : 's'} · ${sample.staged} staged · ${sample.untracked} untracked`;
    }
    first.onchange = () => {
      showOrder();
      summary.textContent = 'Ready to measure · one check at a time';
      note.textContent = 'Results go to git-integrity-perf.log';
    };
    run.onclick = async () => {
      if (running) {
        stop = true;
        run.disabled = true;
        summary.textContent = 'Stopping after the current check…';
        return;
      }
      if (!current()) { summary.textContent = 'The project is busy or has changed. Reopen this action.'; return; }
      running = true;
      stop = false;
      first.disabled = true;
      run.textContent = 'Stop after this check';
      folder.hidden = true;
      note.textContent = 'Closing skips the remaining checks.';
      showOrder();
      try {
        const result = await measureStatus({ repositoryPath, preOpen, first: first.value, invoke, log, update,
          current: () => dialog.open && !stop && current() });
        if (!dialog.open) return;
        const comparisons = { match: 'Full status results agree', different: 'Full status results differ', unknown: 'Full comparison unavailable' };
        summary.textContent = problem[result.outcome] || (result.outcome === 'stopped' ? 'Stopped' :
          `${result.outcome === 'complete' ? 'Checks complete' : 'Checks incomplete'} · ${comparisons[result.comparison]}`);
        note.textContent = result.logged ? 'Recorded in git-integrity-perf.log' : 'Some results could not be logged.';
        folder.hidden = false;
      } finally {
        clearInterval(timer);
        running = first.disabled = run.disabled = false;
        run.textContent = 'Run again';
      }
    };
    dialog.querySelector('.command-close').onclick = () => dialog.close();
    dialog.onclose = () => { clearInterval(timer); dialog.remove(); };
    showOrder();
    document.body.append(dialog);
    dialog.showModal();
    first.focus();
  }

  return { describe, prePush, review, chooseBranch, diagnose, measureStatus };
});
