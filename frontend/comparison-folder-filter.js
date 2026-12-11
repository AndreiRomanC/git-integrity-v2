// Search suggestions are keywords; active filters are exact repository-relative
// folder paths. Only loaded comparison rows are inspected, never the disk.
function createComparisonFolderFilter(onChange, storage) {
  const key = 'comparisonFolderKeywords', presetsVersionKey = 'comparisonFolderSuggestionsVersion';
  const normalize = value => String(value || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
  const keyword = value => normalize(value).toLowerCase().slice(0, 80);
  const foldersIn = typeof comparisonFolderPaths === 'function' ? comparisonFolderPaths : require('./comparison-authors.js').comparisonFolderPaths;
  let suggestions = ['dem', 'farm', 'diagcom', 'fim'];
  try {
    if (storage === undefined) storage = globalThis.localStorage;
    const saved = JSON.parse(storage?.getItem(key) ?? 'null');
    if (Array.isArray(saved)) suggestions = [...new Set(saved.filter(value => typeof value === 'string').map(keyword).filter(Boolean))];
  } catch (_) {}
  const save = () => { try { storage?.setItem(key, JSON.stringify(suggestions)); } catch (_) {} };
  try {
    if ((Number(storage?.getItem(presetsVersionKey)) || 0) < 1) {
      if (suggestions.length && !suggestions.includes('fim')) suggestions.push('fim');
      save(); storage?.setItem(presetsVersionKey, '1');
    }
  } catch (_) {}
  const selected = new Set(), active = new Set();
  let root, chips, picker, input, add, editor, choices, matchesNode, hint;
  let repositoryPath = '', sourceRows, folders = [], matches = [], highlight = -1, limit = 60;
  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  function button(className, text, label) {
    const node = element('button', className, text);
    node.type = 'button'; node.title = label; node.setAttribute('aria-label', label);
    return node;
  }
  const fullPath = path => repositoryPath ? repositoryPath.replace(/[\\/]+$/, '') + '/' + path : path;
  function close(restoreFocus = false) {
    if (!editor) return;
    editor.hidden = true; add.setAttribute('aria-expanded', 'false'); input.value = ''; highlight = -1;
    if (restoreFocus) add.focus();
  }
  function choose(path) {
    if (!folders.includes(path)) return;
    const term = keyword(input.value);
    if (term && !term.includes('/') && !suggestions.includes(term)) { suggestions.push(term); save(); }
    selected.add(path); active.add(path);
    close(); paint(); onChange(); add.focus();
  }
  function paintSuggestions() {
    choices.replaceChildren();
    for (const term of suggestions) {
      const item = element('span', 'comparison-folder-suggestion-item');
      const choice = button('comparison-folder-suggestion', term, `Find folders matching “${term}”`);
      choice.addEventListener('click', () => { input.value = term; highlight = -1; limit = 60; paintMatches(); input.focus(); });
      const remove = button('comparison-folder-remove', '×', `Delete suggestion “${term}”`);
      remove.addEventListener('click', event => {
        event.stopPropagation(); suggestions = suggestions.filter(value => value !== term); save(); paintSuggestions(); input.focus();
      });
      item.append(choice, remove); choices.append(item);
    }
  }
  function paintMatches() {
    if (!matchesNode || editor.hidden) return;
    let query = normalize(input.value).toLowerCase();
    const owner = normalize(repositoryPath).toLowerCase();
    if (owner && query.startsWith(owner + '/')) query = query.slice(owner.length + 1);
    const groups = [[],[],[]];
    for (const path of folders) {
      const lower = path.toLowerCase(), name = lower.split('/').pop();
      if (selected.has(path) || !lower.includes(query)) continue;
      groups[!query || lower === query || name === query ? 0 : name.includes(query) ? 1 : 2].push(path);
    }
    matches = groups.flat();
    hint.textContent = matches.length ? `${matches.length} folders in this comparison · choose a path` : 'No matching folder in this comparison';
    matchesNode.replaceChildren();
    for (const [index, path] of matches.slice(0, limit).entries()) {
      const choice = button('comparison-folder-match', '', `Select folder “${path}”`);
      choice.title = fullPath(path); choice.classList.toggle('highlighted', index === highlight);
      choice.append(element('strong', '', path.split('/').pop()), element('small', '', path));
      choice.addEventListener('click', () => choose(path)); matchesNode.append(choice);
    }
    if (matches.length > limit) {
      const more = button('comparison-folder-more', `Show more · ${matches.length - limit} remaining`, 'Show more matching folders');
      more.addEventListener('click', () => { limit += 60; paintMatches(); }); matchesNode.append(more);
    }
  }
  function paint() {
    if (!chips) return;
    chips.replaceChildren();
    for (const path of selected) {
      const chip = element('span', 'comparison-folder-chip'); chip.title = fullPath(path);
      chip.classList.toggle('active', active.has(path));
      const label = element('label', 'comparison-folder-toggle'); label.title = fullPath(path);
      const toggle = element('input'); toggle.type = 'checkbox'; toggle.checked = active.has(path);
      toggle.setAttribute('aria-label', `Include folder “${path}” and its descendants`);
      toggle.addEventListener('change', () => {
        toggle.checked ? active.add(path) : active.delete(path); chip.classList.toggle('active', toggle.checked);
        onChange(); toggle.focus();
      });
      label.append(toggle, element('span', '', path.split('/').slice(-2).join('/')));
      const remove = button('comparison-folder-remove', '×', `Remove folder filter “${path}”`);
      remove.addEventListener('click', () => { selected.delete(path); active.delete(path); paint(); onChange(); add.focus(); });
      chip.append(label, remove); chips.append(chip);
    }
    paintSuggestions(); paintMatches();
  }
  function initialize() {
    root = element('div', 'comparison-folder-filter'); root.setAttribute('role', 'group'); root.setAttribute('aria-label', 'Folder filters, List only');
    root.title = 'List only · exact folders and descendants; selected subfolders narrow their parent; separate folders combine';
    root.append(element('span', 'comparison-folder-label', 'Folders'));
    chips = element('div', 'comparison-folder-chips'); root.append(chips);
    picker = element('div', 'comparison-folder-picker'); add = button('comparison-folder-add', '+', 'Add folder filter');
    add.setAttribute('aria-expanded', 'false'); add.setAttribute('aria-haspopup', 'dialog');
    editor = element('div', 'comparison-folder-editor'); editor.hidden = true; editor.setAttribute('role', 'dialog'); editor.setAttribute('aria-label', 'Add folder filter');
    editor.append(element('strong', 'comparison-folder-heading', 'Choose a folder'));
    const custom = element('div', 'comparison-folder-custom');
    input = element('input'); input.type = 'search'; input.maxLength = 4096; input.placeholder = 'Folder name or path…'; input.setAttribute('aria-label', 'Find folder by name or path'); input.autocomplete = 'off'; input.spellcheck = false;
    input.addEventListener('input', () => { highlight = -1; limit = 60; paintMatches(); });
    input.addEventListener('keydown', event => {
      if (['ArrowDown','ArrowUp'].includes(event.key)) {
        event.preventDefault(); const size = Math.min(matches.length, limit); if (!size) return;
        highlight = event.key === 'ArrowDown' ? (highlight + 1) % size : (highlight <= 0 ? size - 1 : highlight - 1);
        paintMatches(); matchesNode.children[highlight]?.scrollIntoView?.({block:'nearest'});
      } else if (event.key === 'Enter') {
        event.preventDefault(); event.stopPropagation();
        const exact = matches.find(path => normalize(input.value) === path || normalize(input.value) === normalize(fullPath(path)));
        const path = matches[highlight] || exact || (matches.length === 1 ? matches[0] : null);
        if (path) choose(path); else hint.textContent = matches.length ? 'Choose a folder path below; the name matches more than one folder.' : 'No matching folder in this comparison.';
      }
    });
    custom.append(input); editor.append(custom);
    choices = element('div', 'comparison-folder-suggestions'); editor.append(choices);
    hint = element('span', 'comparison-folder-hint'); hint.setAttribute('role','status'); editor.append(hint);
    matchesNode = element('div', 'comparison-folder-matches'); editor.append(matchesNode);
    add.addEventListener('click', () => {
      if (!editor.hidden) { close(true); return; }
      editor.hidden = false; highlight = -1; limit = 60; paintSuggestions(); paintMatches(); add.setAttribute('aria-expanded', 'true'); input.focus();
    });
    picker.addEventListener('keydown', event => { if (event.key === 'Escape' && !editor.hidden) { event.preventDefault(); event.stopPropagation(); close(true); } });
    picker.addEventListener('focusout', event => { if (event.relatedTarget && !picker.contains(event.relatedTarget)) close(); });
    document.addEventListener('pointerdown', event => { if (!editor.hidden && !picker.contains(event.target)) close(); }, true);
    picker.append(add, editor); root.append(picker); paint();
  }
  return {
    snapshot() { return {selected:[...selected], active:[...active], version:2}; },
    restore(value) {
      selected.clear(); active.clear();
      (value?.selected || []).map(normalize).filter(Boolean).forEach(path => selected.add(path));
      (value?.active || []).map(normalize).forEach(path => { if (selected.has(path)) active.add(path); }); paint();
    },
    activeTerms(enabled = true) { return enabled ? [...active] : []; },
    hide() { if (root) { close(); root.hidden = true; } },
    render(container, visible, options = {}) {
      if (!visible) { if (root) { close(); root.hidden = true; } return; }
      if (options.rows !== sourceRows) { sourceRows = options.rows; folders = foldersIn(sourceRows || []); highlight = -1; }
      const nextOwner = options.repositoryPath || '';
      const ownerChanged = repositoryPath !== nextOwner; repositoryPath = nextOwner;
      if (!root) initialize();
      else if (ownerChanged) { close(); paint(); }
      const target = container.querySelector('.comparison-author-filter') || container;
      const focused = root.contains(document.activeElement) ? document.activeElement : null;
      if (root.parentNode !== target) target.insertBefore(root, target.querySelector('.comparison-author-help'));
      root.hidden = false; paintMatches(); focused?.focus();
    },
  };
}
if (typeof module !== 'undefined' && module.exports) module.exports = {createComparisonFolderFilter};
