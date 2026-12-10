// Presentation-only folder keywords. Save suggestions, never selected or active
// filters. Reuse loaded comparison rows; this control does not read repositories.
function createComparisonFolderFilter(onChange, storage) {
  const key = 'comparisonFolderKeywords';
  const presetsVersionKey = 'comparisonFolderSuggestionsVersion';
  const normalize = value => String(value || '').trim().replace(/\\/g, '/').toLowerCase().slice(0, 80);
  let suggestions = ['dem', 'farm', 'diagcom', 'fim'];
  try {
    if (storage === undefined) storage = globalThis.localStorage;
    const saved = JSON.parse(storage?.getItem(key) ?? 'null');
    if (Array.isArray(saved)) suggestions = [...new Set(saved.filter(value => typeof value === 'string').map(normalize).filter(Boolean))];
  } catch (_) { /* Unavailable preferences must not prevent comparing files. */ }
  try {
    // Add the new preset once to existing custom lists (for example dem/errm).
    // Keep an explicitly empty list empty, and respect later deletion of fim.
    if ((Number(storage?.getItem(presetsVersionKey)) || 0) < 1) {
      if (suggestions.length && !suggestions.includes('fim')) suggestions.push('fim');
      storage?.setItem(key, JSON.stringify(suggestions));
      storage?.setItem(presetsVersionKey, '1');
    }
  } catch (_) { /* Optional suggestion migration must not prevent comparing. */ }
  const selected = new Set(), active = new Set();
  let root, chips, picker, input, add, editor, choices;
  const save = () => { try { storage?.setItem(key, JSON.stringify(suggestions)); } catch (_) {} };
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
  function close(restoreFocus = false) {
    if (!editor) return;
    editor.hidden = true; add.setAttribute('aria-expanded', 'false'); input.value = '';
    if (restoreFocus) add.focus();
  }
  function choose(value) {
    const term = normalize(value);
    if (!term) { input.focus(); return; }
    if (!suggestions.includes(term)) { suggestions.push(term); save(); }
    selected.add(term); active.add(term);
    close(); paint(); onChange(); add.focus();
  }
  function paintSuggestions() {
    choices.replaceChildren();
    for (const term of suggestions.filter(term => !selected.has(term))) {
      const suggestion = element('span', 'comparison-folder-suggestion-item');
      const choice = button('comparison-folder-suggestion', term, `Add folder filter “${term}”`);
      choice.addEventListener('click', () => choose(term));
      const remove = button('comparison-folder-remove', '×', `Delete suggestion “${term}”`);
      remove.addEventListener('click', event => {
        event.stopPropagation();
        suggestions = suggestions.filter(value => value !== term); save();
        paintSuggestions(); input.focus();
      });
      suggestion.append(choice, remove); choices.append(suggestion);
    }
    if (!choices.children.length) choices.append(element('span', 'comparison-folder-hint', suggestions.length ? 'All suggestions added' : 'No saved suggestions'));
  }
  function paint() {
    if (!chips) return;
    chips.replaceChildren();
    for (const term of selected) {
      const chip = element('span', 'comparison-folder-chip');
      chip.classList.toggle('active', active.has(term));
      const label = element('label', 'comparison-folder-toggle');
      label.title = `Folder or descendant matches “${term}”`;
      const toggle = element('input'); toggle.type = 'checkbox'; toggle.checked = active.has(term);
      toggle.setAttribute('aria-label', `Folder or descendant matches “${term}”`);
      toggle.addEventListener('change', () => {
        toggle.checked ? active.add(term) : active.delete(term);
        chip.classList.toggle('active', toggle.checked);
        onChange(); toggle.focus();
      });
      label.append(toggle, element('span', '', term));
      const remove = button('comparison-folder-remove', '×', `Remove folder filter “${term}”`);
      remove.addEventListener('click', () => {
        selected.delete(term); active.delete(term);
        paint(); onChange(); add.focus();
      });
      chip.append(label, remove); chips.append(chip);
    }
    paintSuggestions();
  }
  function initialize() {
    root = element('div', 'comparison-folder-filter');
    root.setAttribute('role', 'group'); root.setAttribute('aria-label', 'Folder filters, List only');
    root.title = 'List only · includes all descendants; selected subfolders narrow their parent; separate folders combine';
    root.append(element('span', 'comparison-folder-label', 'Folders'));
    chips = element('div', 'comparison-folder-chips'); root.append(chips);
    picker = element('div', 'comparison-folder-picker');
    add = button('comparison-folder-add', '+', 'Add folder filter');
    add.setAttribute('aria-expanded', 'false'); add.setAttribute('aria-haspopup', 'dialog');
    editor = element('div', 'comparison-folder-editor'); editor.hidden = true;
    editor.setAttribute('role', 'dialog'); editor.setAttribute('aria-label', 'Add folder filter');
    editor.append(element('strong', 'comparison-folder-heading', 'Add folder filter'));
    editor.append(element('span', 'comparison-folder-hint', 'Suggestions'));
    choices = element('div', 'comparison-folder-suggestions'); editor.append(choices);
    const custom = element('div', 'comparison-folder-custom');
    input = element('input'); input.type = 'text'; input.maxLength = 80;
    input.placeholder = 'Another folder keyword'; input.setAttribute('aria-label', 'New folder keyword');
    input.autocomplete = 'off'; input.spellcheck = false;
    const submit = button('comparison-folder-add', 'Add', 'Add and activate folder filter');
    submit.addEventListener('click', () => choose(input.value));
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); choose(input.value); }
    });
    add.addEventListener('click', () => {
      if (!editor.hidden) { close(true); return; }
      paintSuggestions(); editor.hidden = false; add.setAttribute('aria-expanded', 'true'); input.focus();
    });
    picker.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !editor.hidden) { event.preventDefault(); event.stopPropagation(); close(true); }
    });
    picker.addEventListener('focusout', event => {
      if (event.relatedTarget && !picker.contains(event.relatedTarget)) close();
    });
    // One listener for this persistent control; rerenders reuse it.
    document.addEventListener('pointerdown', event => { if (!editor.hidden && !picker.contains(event.target)) close(); }, true);
    custom.append(input, submit); editor.append(custom);
    picker.append(add, editor); root.append(picker); paint();
  }
  return {
    snapshot() { return {selected:[...selected], active:[...active]}; },
    restore(value) {
      selected.clear(); active.clear();
      (value?.selected || []).forEach(term => selected.add(normalize(term)));
      (value?.active || []).forEach(term => { if (selected.has(normalize(term))) active.add(normalize(term)); });
      paint();
    },
    activeTerms(enabled = true) { return enabled ? [...active] : []; },
    hide() { if (root) { close(); root.hidden = true; } },
    render(container, visible) {
      if (!visible) { if (root) { close(); root.hidden = true; } return; }
      if (!root) initialize();
      const target = container.querySelector('.comparison-author-filter') || container;
      const focused = root.contains(document.activeElement) ? document.activeElement : null;
      if (root.parentNode !== target) target.insertBefore(root, target.querySelector('.comparison-author-help'));
      root.hidden = false;
      focused?.focus();
    },
  };
}
if (typeof module !== 'undefined' && module.exports) module.exports = {createComparisonFolderFilter};
