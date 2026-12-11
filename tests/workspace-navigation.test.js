const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const app = fs.readFileSync(require('node:path').join(__dirname, '../frontend/app.js'), 'utf8');
function load(names, context) {
  context.$ ||= () => null;
  context.rememberComparisonSession ||= () => {};
  context.resumeComparisonSession ||= () => false;
  context.syncComparisonRevisionTools ||= () => {};
  context.graphBranchRefsForCommit ||= () => [];
  context.comparisonIncludesSame ||= () => false;
  context.ComparisonNavigation = require('../frontend/comparison-navigation.js');
  context.renderCommander ||= () => {};
  names = ['comparisonRepository', 'comparisonBranches', 'setCompareOrigin', 'commanderComparisonSpec', 'renderComparisonLocation', ...names];
  if (names.includes('openCommanderDirectory')) names = ['commanderDownloadSnapshot', ...names];
  vm.createContext(context);
  for (const name of names) {
    const code = app.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n}`))?.[0];
    assert.ok(code, name);
    vm.runInContext(code, context);
  }
  return context;
}
function escapeFixture() {
  const flags = new Set(['open']);
  let modal = false, floating = false;
  const picker = { hidden: true };
  const context = {
    state: { view: 'commander', draft: 'Keep draft', staged: ['a.txt'] },
    refs: { changesDrawer: { contains: () => true, classList: { contains: x => flags.has(x), remove: x => flags.delete(x) } }, submoduleMenu: { hidden: true } },
    document: { activeElement: {}, querySelector: s => s === 'dialog[open]' ? modal : floating ? { remove: () => { floating = false; } } : null },
    $: s => s === '#repoPickerMenu' ? picker : { focus: () => context.focused = true },
    closeSubmoduleMenu: () => { context.refs.submoduleMenu.hidden = true; },
    returnToProjectNavigator: () => { context.navigated = true; },
  };
  load(['closeWorkingTree', 'handleWorkspaceEscape'], context);
  const press = extras => {
    const event = { key: 'Escape', ...extras, preventDefault() { this.prevented = true; }, stopImmediatePropagation() { this.stopped = true; } };
    context.handleWorkspaceEscape(event); return event;
  };
  return { context, flags, picker, press, modal: value => { modal = value; }, floating: value => { floating = value; } };
}
test('Escape closes Working tree only, preserving draft/staging and restoring focus', () => {
  const f = escapeFixture();
  const before = JSON.stringify(f.context.state);
  const event = f.press();
  assert.equal(f.flags.has('open'), false);
  assert.equal(JSON.stringify(f.context.state), before);
  assert.equal(f.context.navigated, undefined);
  assert.equal(f.context.focused, true);
  assert.equal(event.stopped, true);
  f.press(); assert.equal(f.context.navigated, true);
});
test('Escape leaves native dialogs, handled keys and IME alone', () => {
  const f = escapeFixture(); f.modal(true);
  assert.equal(f.press().prevented, undefined);
  f.modal(false);
  for (const event of [{ defaultPrevented: true }, { isComposing: true }, { key: 'Enter' }]) assert.equal(f.press(event).prevented, undefined);
  assert.equal(f.flags.has('open'), true);
});
test('Escape closes menus before the Working tree underneath', () => {
  const f = escapeFixture(); f.floating(true); f.picker.hidden = false; f.context.refs.submoduleMenu.hidden = false;
  f.press(); assert.equal(f.picker.hidden, false);
  f.press(); assert.equal(f.picker.hidden, true);
  f.press(); assert.equal(f.context.refs.submoduleMenu.hidden, true);
  assert.equal(f.flags.has('open'), true);
  f.press(); assert.equal(f.flags.has('open'), false);
});
function navigationFixture(selected, submoduleContext = null, previousMode = 'submodule') {
  let click;
  const context = {
    state: { repository: { path: '/repo' }, view: 'explorer', selectedEntry: selected, currentPath: 'folder', compareMode: previousMode, commanderPath: 'stale-submodule-path' },
    refs: { search: { value: 'old filter' } },
    $: () => ({ addEventListener: (_, fn) => { click = fn; } }),
    currentSubmoduleCompareContext: () => submoduleContext,
    closeSubmoduleGraph() {}, resetFooterForContextChange() {}, render() {},
    parentPathOf: p => p.split('/').slice(0, -1).join('/'),
    syncLocalDriveToCommanderPath: () => { context.openedDrive = context.state.commanderPath; },
    openSubmoduleCompareFromEntry: (entry, options) => { context.openedModule = { entry, options }; },
  };
  load([], context);
  vm.runInContext(app.slice(app.indexOf("$('#navCommander').addEventListener"), app.indexOf('refs.compareModeGit.addEventListener')), context);
  return { context, click: () => click() };
}
test('Compare & Sync defaults to Local Drive for files/folders/root, independent of old tab', () => {
  for (const old of ['git', 'submodule', 'local-drive']) {
    for (const [selected, path] of [[{ kind: 'file', relative_path: 'folder/nested/a.txt' }, 'folder/nested'], [{ kind: 'folder', relative_path: 'folder/nested' }, 'folder/nested'], [null, 'folder']]) {
      const f = navigationFixture(selected, null, old); f.click();
      assert.equal(f.context.state.compareMode, 'local-drive');
      assert.equal(f.context.openedDrive, path);
    }
  }
});
test('Compare & Sync reuses submodule context and does not reset an already open comparison', () => {
  const selected = { kind: 'submodule', relative_path: 'modules/dep' };
  const f = navigationFixture(selected, { entry: selected, innerPath: 'src' }); f.click();
  assert.equal(f.context.state.compareMode, 'submodule');
  assert.equal(f.context.openedModule.options.innerPath, 'src');
  const g = navigationFixture(null); g.context.state.view = 'commander'; g.click();
  assert.equal(g.context.openedDrive, undefined);
});
test('fresh graph comparisons reset to drill-down; explicit List choice is idempotent', async () => {
  for (const name of ['openGraphBranchCompare', 'openGraphRevisionCompare']) {
    const c = load(['openRepositoryRevisionCompare', name], { state: { repository: { path: '/repo' }, compareFlatMode: true }, refs: { search: {} },
      activeRepositoryContext: () => ({ path: '/repo', isSubmodule: false }), closeSubmoduleGraph() {}, render() {}, openCommanderDirectory: async () => {},
    });
    await c[name]('main', 'feature'); assert.equal(c.state.compareFlatMode, false);
  }
  let calls = 0;
  const c = load(['setComparisonListMode'], { state: { compareFlatMode: false, subCompareFlatMode: false, commanderRows: ['stale'], commanderPath: 'src', submoduleCompare: { rows: ['stale'] } }, renderCommander() {}, openCommanderDirectory: () => calls++, openSubmoduleCompareDirectory: () => calls++ });
  c.setComparisonListMode(false, true); c.setComparisonListMode(false, true);
  assert.equal(calls, 1); assert.equal(c.state.commanderRows.length, 0);
  c.setComparisonListMode(false, false); assert.equal(calls, 2);
  c.setComparisonListMode(true, true); assert.equal(calls, 3); assert.equal(c.state.submoduleCompare.rows.length, 0);
});
test('restore comparison reuses Git Compare at the selected path, ignoring a stale submodule graph', async () => {
  let opened;
  const c = load(['openRepositoryRevisionCompare'], {
    state: { repository: { path: '/parent' }, submoduleGraph: { repository: { path: '/parent/dep' } }, compareMode: 'submodule', compareFlatMode: true, commanderRows: ['old'], branchCompareLeftRevision: 'stale', branchCompareRightRevision: 'stale' },
    refs: { search: { value: 'old filter' } },
    closeSubmoduleGraph() { c.state.submoduleGraph = null; }, render() {},
    openCommanderDirectory: async path => { opened = path; },
  });
  await c.openRepositoryRevisionCompare('exact-old-sha', 'exact-new-sha', 'src', 'src/a.txt');
  assert.equal(opened, 'src');
  assert.equal(c.state.repository.path, '/parent');
  assert.equal(c.state.submoduleGraph, null);
  assert.equal(c.state.compareMode, 'git');
  assert.equal(c.state.gitCompareMode, 'refs');
  assert.equal(c.state.compareFlatMode, false);
  assert.equal(c.state.commanderFocus, 'src/a.txt');
  assert.equal(c.state.branchCompareLeftRef, 'exact-old-sha');
  assert.equal(c.state.branchCompareRightRef, 'exact-new-sha');
  assert.equal(c.state.branchCompareLeftRevision, '');
  assert.equal(c.state.commanderRows.length, 0);
});
test('late comparison response cannot install a list after switching tab or layout', async () => {
  for (const submodule of [false, true]) {
    for (const change of ['layout', 'tab', 'revision', 'session']) {
      let finish;
      const comparison = { submodulePath: 'module', leftRef: 'a', rightRef: 'b', rows: [] };
      const c = {
        state: { repository: { path: '/repo' }, view: 'commander', compareMode: submodule ? 'submodule' : 'git', gitCompareMode: 'refs', compareFlatMode: true, subCompareFlatMode: true, submoduleCompare: comparison, commanderRows: [], branchCompareLeftRef: 'a', branchCompareRightRef: 'b' },
        refs: { commanderRows: {}, subCompareRows: {} }, ensureBranchCompareRefs() {},
        openCommanderDirectoryGuard: () => () => true, openSubmoduleCompareDirectoryGuard: () => () => true,
        invoke: () => new Promise(resolve => { finish = resolve; }), render: () => { c.rendered = true; }, status() {}, revisionDisplay: String,
        comparisonCsvExports: { git: { set() {} }, submodule: { set() {} } },
      };
      load([submodule ? 'openSubmoduleCompareDirectory' : 'openCommanderDirectory'], c);
      const pending = submodule ? c.openSubmoduleCompareDirectory('') : c.openCommanderDirectory('');
      if (change === 'session') c.state.comparisonSession = 2;
      else if (change === 'tab') c.state.compareMode = 'local-drive';
      else if (change === 'layout') c.state[submodule ? 'subCompareFlatMode' : 'compareFlatMode'] = false;
      else if (submodule) comparison.rightRef = 'other'; else c.state.branchCompareRightRef = 'other';
      finish({ rows: ['stale'] }); await pending;
      assert.equal(c.rendered, undefined);
      assert.equal((submodule ? comparison.rows : c.state.commanderRows).length, 0);
    }
  }
});

test('pending comparison clears old rows and exposes loading state across rerenders', async () => {
  for (const submodule of [false,true]) {
    let finish;
    const compare = {submodulePath:'module',leftRef:'a',rightRef:'b',rows:['old']};
    const c = {
      state:{repository:{path:'/repo'},view:'commander',compareMode:submodule?'submodule':'git',gitCompareMode:'refs',
        compareFlatMode:true,subCompareFlatMode:true,submoduleCompare:compare,commanderRows:['old'],branchCompareLeftRef:'a',branchCompareRightRef:'b'},
      refs:{commanderRows:{},subCompareRows:{}}, ensureBranchCompareRefs(){},
      openCommanderDirectoryGuard:()=>()=>true,openSubmoduleCompareDirectoryGuard:()=>()=>true,
      invoke:()=>new Promise(resolve=>{finish=resolve;}),render(){},status(){},revisionDisplay:String,
      comparisonCsvExports: { git: { set() {} }, submodule: { set() {} } },
    };
    load([submodule?'openSubmoduleCompareDirectory':'openCommanderDirectory'],c);
    const pending = submodule?c.openSubmoduleCompareDirectory(''):c.openCommanderDirectory('');
    assert.equal((submodule?compare.rows:c.state.commanderRows).length,0);
    assert.ok(submodule?compare.loading:c.state.commanderComparisonLoading);
    finish({rows:['new']}); await pending;
    assert.equal(submodule?compare.loading:c.state.commanderComparisonLoading,null);
    assert.equal((submodule?compare.rows:c.state.commanderRows)[0],'new');
  }
});

test('comparison renderer retains loading instead of painting a previous context', () => {
  const element=()=>({classList:{toggle(){}},setAttribute(){},closest(){return this;},value:'',innerHTML:''});
  const refs=new Proxy({}, {get(o,k){return o[k] ||= element();}});
  const c={state:{repository:{path:'/repo'},compareMode:'git',gitCompareMode:'refs',compareFlatMode:true,commanderComparisonLoading:{},commanderRows:['old']},
    refs,localDriveWorkspace:null,renderCommanderBreadcrumbs(){},renderBranchCompareSelectors(){},$:element,
    comparisonFolderFilter:{hide(){},render(){},activeTerms:()=>[]},
    comparisonCsvExports:{git:{set(){}},submodule:{set(){}}}};
  load(['renderCommander'],c);c.renderCommander();
  assert.match(refs.commanderRows.innerHTML,/Loading comparison/);
  assert.doesNotMatch(refs.commanderRows.innerHTML,/old/);
});

for (const submodule of [false, true]) test(`${submodule ? 'Submodule' : 'Git'}: navigation uses the displayed commits; Compare explicitly resolves refs again`, async () => {
  const requests = [], a = 'a'.repeat(40), b = 'b'.repeat(40);
  const compare = {submodulePath:'module', leftRef:'main', rightRef:'origin/main', rows:[]};
  const c = {state:{repository:{path:'/repo'}, view:'commander', compareMode:submodule?'submodule':'git', gitCompareMode:'refs',
    branchCompareLeftRef:'main', branchCompareRightRef:'origin/main', submoduleCompare:compare},
    refs:{commanderRows:{},subCompareRows:{}}, ensureBranchCompareRefs(){},
    openCommanderDirectoryGuard:()=>()=>true, openSubmoduleCompareDirectoryGuard:()=>()=>true,
    invoke:async (cmd,args)=>{requests.push(args);return {repository_path:'/repo',relative_path:args.relativePath,rows:[],left_revision:a,right_revision:b};},
    render(){},status(){},revisionDisplay:String,comparisonCsvExports:{submodule:{set(){}}}};
  const fn = submodule?'openSubmoduleCompareDirectory':'openCommanderDirectory';load([fn],c);
  await c[fn](''); assert.equal(requests[0].leftRef,'main');
  await c[fn]('folder'); assert.equal(requests[1].leftRef,a);assert.equal(requests[1].rightRef,b);
  await c[fn]('folder',{refreshRefs:true});assert.equal(requests[2].rightRef,'origin/main');
  if(submodule) compare.rightRef='another'; else c.state.branchCompareRightRef='another';
  await c[fn]('folder');assert.equal(requests[3].rightRef,'another','a changed pair cannot inherit the old resolved commits');
  c.invoke=async()=>{throw Error('Unknown revision');};await c[fn]('',{refreshRefs:true});
  assert.equal((submodule?compare.rows:c.state.commanderRows).length,0);
  assert.equal(submodule?compare.rightRevision:c.state.branchCompareRightRevision,'');
  assert.match(submodule?compare.error:c.state.commanderComparisonError,/Unknown revision/);
});
