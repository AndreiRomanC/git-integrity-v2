// Presentation-only folder keywords. Save the vocabulary, never active filters.
// Reuse the loaded comparison rows; this control does not read repositories.
function createComparisonFolderFilter(onChange, storage) {
  const key = 'comparisonFolderKeywords';
  const normalize = value => String(value || '').trim().replace(/\\/g, '/').toLowerCase().slice(0, 80);
  let terms = ['dem', 'farm', 'diagcom'];
  try {
    if (storage === undefined) storage = globalThis.localStorage;
    const saved = JSON.parse(storage?.getItem(key) ?? 'null');
    if (Array.isArray(saved)) terms = [...new Set(saved.filter(value => typeof value === 'string').map(normalize).filter(Boolean))];
  } catch (_) { /* Unavailable preferences must not prevent comparing files. */ }
  const active = new Set();
  let root, chips, input, add, editor;
  const save = () => { try { storage?.setItem(key, JSON.stringify(terms)); } catch (_) {} };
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
  function paint() {
    if (!chips) return;
    chips.replaceChildren();
    for (const term of terms) {
      const chip = element('span', 'comparison-folder-chip');
      const toggle = button('comparison-folder-toggle', term, `Folder path contains “${term}”`);
      toggle.setAttribute('aria-pressed', String(active.has(term)));
      chip.classList.toggle('active', active.has(term));
      toggle.addEventListener('click', () => {
        active.has(term) ? active.delete(term) : active.add(term);
        chip.classList.toggle('active', active.has(term));
        toggle.setAttribute('aria-pressed', String(active.has(term)));
        onChange();
        toggle.focus();
      });
      const remove = button('comparison-folder-remove', '×', `Remove folder filter “${term}”`);
      remove.addEventListener('click', () => {
        terms = terms.filter(value => value !== term); active.delete(term);
        save(); paint(); onChange(); add.focus();
      });
      chip.append(toggle, remove); chips.append(chip);
    }
  }
  function initialize() {
    root = element('div', 'comparison-folder-filter');
    root.setAttribute('role', 'group'); root.setAttribute('aria-label', 'Folder filters, List only');
    root.title = 'List only · folder path contains any active keyword · filenames are not matched';
    root.append(element('span', 'comparison-folder-label', 'Folders'));
    chips = element('div', 'comparison-folder-chips'); root.append(chips);
    add = button('comparison-folder-add', '+', 'Add folder filter');
    add.setAttribute('aria-expanded', 'false');
    editor = element('span', 'comparison-folder-editor'); editor.hidden = true;
    input = element('input'); input.type = 'text'; input.maxLength = 80;
    input.placeholder = 'Folder keyword'; input.setAttribute('aria-label', 'New folder keyword');
    input.autocomplete = 'off'; input.spellcheck = false;
    const submit = button('comparison-folder-add', 'Add', 'Add and activate folder filter');
    const cancel = button('comparison-folder-remove', '×', 'Cancel adding folder filter');
    function close() { editor.hidden = true; add.hidden = false; add.setAttribute('aria-expanded', 'false'); input.value = ''; }
    function commit() {
      const term = normalize(input.value);
      if (!term) { input.focus(); return; }
      if (!terms.includes(term)) { terms.push(term); save(); }
      active.add(term); close(); paint(); onChange(); add.focus();
    }
    add.addEventListener('click', () => { editor.hidden = false; add.hidden = true; add.setAttribute('aria-expanded', 'true'); input.focus(); });
    submit.addEventListener('click', commit);
    cancel.addEventListener('click', () => { close(); add.focus(); });
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation();
        if (event.key === 'Enter') commit(); else { close(); add.focus(); }
      }
    });
    editor.append(input, submit, cancel); root.append(add, editor); paint();
  }
  return {
    activeTerms(enabled = true) { return enabled ? [...active] : []; },
    hide() { if (root) root.hidden = true; },
    render(container, visible) {
      if (!visible) { if (root) root.hidden = true; return; }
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
