(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.WorkingTreeSelection = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function create({selection, container, context, menu, action, summary}) {
    let rows = [], visible = [], scope = '', submodules = new Set();
    const key = () => { const c = context(); return JSON.stringify([c.path,c.head,c.generation,c.scope]); };
    function paint() {
      container.querySelectorAll('[data-change-compare-path]').forEach(node => {
        const selected = selection.has(node.dataset.changeComparePath);
        node.classList.toggle('item-selected',selected); node.setAttribute('aria-selected',String(selected));
      });
      summary(selection.values().length);
    }
    function pick(event, row, rightClick = false) {
      if (key() !== scope) return false;
      const path = row.dataset.changeComparePath;
      if (rightClick) selection.context(path, visible); else selection.select(path,event,visible);
      paint(); return true;
    }
    container.addEventListener('click', event => {
      const row = event.target.closest('[data-change-compare-path]');
      if (row && !event.target.closest('input,button')) pick(event,row);
    });
    container.addEventListener('keydown', event => {
      const row = event.target.closest('[data-change-compare-path]');
      if (row && !event.target.closest('input,button') && [' ','Enter'].includes(event.key)) { event.preventDefault(); pick(event,row); }
    });
    container.addEventListener('contextmenu', event => {
      const row = event.target.closest('[data-change-compare-path]');
      if (!row || !pick(event,row,true)) return;
      event.preventDefault();
      const selected = rows.filter(r => selection.has(r.path));
      const captured = {...context()}, capturedScope = scope, signature = JSON.stringify(selected);
      const selectedPaths = new Set(selected.map(r=>r.path));
      const current = () => key() === capturedScope && JSON.stringify(rows.filter(r => selectedPaths.has(r.path))) === signature;
      const run = (kind, targets) => { if (current()) return action(kind,targets.map(r=>r.path),captured,current); };
      const staged = selected.filter(r=>r.staged), count = selected.length;
      const modules = selected.some(r=>submodules.has(r.path));
      menu(event,[{header:`${count} selected · Working tree`},
        {label:`Stage ${count} selected`,run:()=>run('stage',selected)},
        {label:`Unstage ${staged.length} selected`,disabled:!staged.length,detail:'Keeps your files unchanged',run:()=>run('unstage',staged)},
        {label:`Restore ${count} selected from HEAD…`,disabled:modules, danger:true,detail:modules?'Select files; submodules have their own restore action':'Replaces selected files and staged content with their HEAD versions',run:()=>run('restore',selected)},
        {label:`Delete ${count} selected…`,disabled:modules,danger:true,detail:modules?'Select files; repository folders are protected':'Move to Trash / Recycle Bin; does not stage deletion',run:()=>run('trash',selected)},
        {label:'Clear selection',run:()=>{selection.clear();paint();}},
      ].map((item,index)=>({id:`working-selection-${index}`,...item})));
    });
    return { update(next, roots) { rows=next; visible=rows.map(r=>r.path); submodules=roots; scope=key(); selection.sync(scope,visible); paint(); } };
  }
  return {create};
});
