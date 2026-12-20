// The report is local to this dialog. Never reuse a previous review after a write.
(function (root) {
  const states = {
    repairable: 'Git link missing', link_blocked: 'Git link missing · Review', missing: 'Not initialized', local: 'Local changes',
    attention: 'Needs attention', healthy: 'Healthy',
  };
  function visibleRows(rows, showHealthy) {
    const priority = ['repairable', 'link_blocked', 'missing', 'attention', 'local', 'healthy'];
    return rows.filter(row => row.state !== 'healthy' || showHealthy)
      .sort((a, b) => priority.indexOf(a.state) - priority.indexOf(b.state));
  }
  function eligible(row) {
    return !!row.token && !!row.expected && (
      (row.state === 'missing' && row.action === 'initialize') ||
      (row.state === 'repairable' && row.action === 'repair'));
  }

  async function apply(rows, { repositoryPath, invoke, current, onProgress }) {
    const results = [];
    for (const row of rows) {
      if (!current() || !eligible(row)) {
        results.push({ ...row, result: 'Skipped', reason: 'Stopped before processing this module.' });
        continue;
      }
      onProgress(row, results.length + 1);
      const args = { repositoryPath, relativePath: row.path, reviewToken: row.token };
      try {
        if (row.action === 'repair') await invoke('repair_submodule_link', { ...args, expected: row.expected });
        else await invoke('init_submodule', args);
        results.push({ ...row, result: row.action === 'repair' ? 'Reconnected' : 'Initialized', reason: '' });
      } catch (error) {
        const reason = String(error);
        results.push({ ...row, result: reason.startsWith('Skipped.') ? 'Skipped' : 'Failed', reason });
      }
    }
    return results;
  }

  function open({ dialog, repositoryPath, invoke, current, refresh }) {
    if (dialog.open) return;
    const find = name => dialog.querySelector(`[data-health-${name}]`);
    const list = find('list'), message = find('status'), submit = find('submit'), select = find('select');
    const healthy = find('healthy'), rescan = find('rescan'), back = find('back'), close = find('close');
    const chosen = new Set();
    const session = Symbol();
    dialog.healthSession = session;
    let rows = [], phase, stopped = false, disposed = false;
    const active = () => !disposed && dialog.healthSession === session && dialog.open && current();
    const updateButtons = () => {
      const review = phase === 'review', writing = phase === 'writing';
      close.disabled = writing;
      back.hidden = phase !== 'confirm' && !writing;
      back.disabled = stopped;
      back.textContent = writing ? (stopped ? 'Stopping…' : 'Stop after current') : 'Back';
      rescan.hidden = !(review || phase === 'done' || phase === 'error');
      select.hidden = !review || !rows.some(eligible);
      select.textContent = chosen.size ? 'Clear selection' : 'Select safe';
      healthy.parentElement.hidden = !review || !rows.some(r => r.state === 'healthy');
      submit.hidden = !review && phase !== 'confirm';
      submit.disabled = !chosen.size || submit.hidden;
      submit.textContent = phase === 'confirm' ? `Confirm repair (${chosen.size})` : `Repair selected${chosen.size ? ' (' + chosen.size + ')' : ''}`;
      if (review) message.textContent = chosen.size ? `${chosen.size} selected · Review before applying` : 'Read-only scan · No changes made';
    };
    function render(items) {
      const fragment = document.createDocumentFragment();
      for (const row of items) {
        const item = document.createElement('div');
        item.className = 'health-row';
        item.dataset.state = row.result || row.state;
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.setAttribute('aria-label', row.path);
        box.checked = chosen.has(row);
        box.disabled = phase !== 'review' || !eligible(row);
        box.hidden = box.disabled;
        box.onchange = () => {
          if (box.checked) chosen.add(row); else chosen.delete(row);
          updateButtons();
        };
        const text = document.createElement('div');
        const path = document.createElement('code');
        path.textContent = row.path;
        text.append(path);
        if (row.reason) {
          const note = document.createElement('small');
          note.setAttribute('data-copy-text', '');
          note.textContent = row.reason;
          text.append(note);
        }
        const label = document.createElement('strong');
        label.textContent = row.result || (phase === 'confirm' ? (row.action === 'repair' ? 'Reconnect link' : 'Initialize') : states[row.state]);
        const commit = document.createElement('code');
        commit.textContent = row.expected.slice(0, 8);
        commit.title = row.expected ? `Project commit · ${row.expected}` : '';
        item.append(box, text, label, commit);
        fragment.append(item);
      }
      list.replaceChildren(fragment);
      updateButtons();
    }
    function review() {
      phase = 'review';
      const visible = visibleRows(rows, healthy.checked);
      render(visible);
      if (!visible.length) list.textContent = rows.length ? 'All checked submodules are healthy.' : 'No submodules in the project index.';
    }
    async function scan() {
      phase = 'scan';
      chosen.clear();
      healthy.checked = false;
      find('summary').textContent = 'Checking local files and Git metadata…';
      message.textContent = 'Scanning · No network access';
      render([]);
      try {
        rows = await invoke('scan_submodule_health', { repositoryPath });
        if (!active()) return;
        find('summary').textContent = Object.entries(states).map(([key, title]) =>
          [title, rows.filter(r => r.state === key).length]).filter(([, count]) => count)
          .map(([title, count]) => `${title} ${count}`).join('   ·   ') || 'No submodules';
        review();
        list.scrollTop = 0;
      } catch (error) {
        if (!active()) return;
        phase = 'error';
        find('summary').textContent = 'Scan unavailable';
        list.textContent = String(error);
        message.textContent = 'No changes made';
        updateButtons();
      } finally {
        if (!disposed && dialog.healthSession === session && !current()) dialog.close();
      }
    }

    find('project').textContent = repositoryPath;
    healthy.onchange = review;
    rescan.onclick = scan;
    select.onclick = () => {
      if (chosen.size) chosen.clear(); else rows.filter(eligible).forEach(row => chosen.add(row));
      review();
    };
    close.onclick = () => { if (phase !== 'writing') dialog.close(); };
    dialog.oncancel = event => { if (phase === 'writing') event.preventDefault(); };
    dialog.onclose = () => { if (!dialog.open) disposed = true; };
    back.onclick = () => {
      if (phase === 'writing') { stopped = true; updateButtons(); }
      else review();
    };
    submit.onclick = async () => {
      if (!active()) { dialog.close(); return; }
      const selected = visibleRows(rows, false).filter(r => chosen.has(r) && eligible(r));
      if (!selected.length) return;
      if (phase === 'review') {
        phase = 'confirm';
        render(selected);
        list.scrollTop = 0;
        message.textContent = selected.some(row => row.action === 'initialize')
          ? 'Initialize empty folders (may download files). Reconnect links without changing files.'
          : 'Create missing .git links only. Keep files, staged changes and local commits.';
        back.focus();
        return;
      }
      if (phase !== 'confirm') return;
      phase = 'writing';
      updateButtons();
      const results = await apply(selected, { repositoryPath, invoke, current: () => !stopped && active(),
        onProgress: (row, n) => { message.textContent = `${n}/${selected.length} · ${row.path}`; } });
      if (!active()) { dialog.close(); return; }
      phase = 'done';
      stopped = false;
      const failed = results.filter(r => r.result === 'Failed').length;
      const skipped = results.filter(r => r.result === 'Skipped').length;
      find('summary').textContent = `${results.length - failed - skipped} repaired   ·   ${skipped} skipped   ·   ${failed} failed`;
      message.textContent = failed ? 'Review failed items before retrying. Git may have partially initialized them.' : 'Review complete';
      render(results);
      list.scrollTop = 0;
      close.focus();
      try { await refresh(); } catch (e) {
        if (active() && phase === 'done') message.textContent = `Refresh failed · ${String(e)}`;
      }
    };
    dialog.showModal();
    return scan();
  }
  root.SubmoduleHealth = { open, apply, eligible, visibleRows };
})(typeof window === 'undefined' ? module.exports : window);
