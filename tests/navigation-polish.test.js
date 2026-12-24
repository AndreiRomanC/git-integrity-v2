'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(root, 'frontend', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'frontend', 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'frontend', 'styles.css'), 'utf8');

function extractFunction(name) {
  const start = app.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist`);
  const brace = app.indexOf('{', start);
  let depth = 0;
  for (let index = brace; index < app.length; index++) {
    if (app[index] === '{') depth++;
    else if (app[index] === '}' && --depth === 0) return app.slice(start, index + 1);
  }
  throw new Error(`Could not extract ${name}`);
}

function loadFunction(name) {
  const context = { result: null };
  vm.runInNewContext(`${extractFunction(name)}; result = ${name};`, context);
  return context.result;
}

test('Repository History Enter navigation cycles loaded matches in both directions', () => {
  const cycle = loadFunction('cyclicSearchMatchId');
  assert.equal(cycle(['a', 'b', 'c'], null, 1), 'a');
  assert.equal(cycle(['a', 'b', 'c'], 'a', 1), 'b');
  assert.equal(cycle(['a', 'b', 'c'], 'c', 1), 'a');
  assert.equal(cycle(['a', 'b', 'c'], 'a', -1), 'c');
  assert.match(app, /event\.key === 'Enter' && state\.view === 'graph'/);
  assert.match(app, /goToGraphSearchMatch\(event\.shiftKey \? -1 : 1\)/);
});

test('general file comparison groups consecutive changed rows into navigable blocks', () => {
  const blocks = loadFunction('comparisonBlocks');
  assert.deepEqual(JSON.parse(JSON.stringify(blocks([
    { same: true }, { same: false }, { same: false }, { same: true }, { same: false },
  ]))), [{ start: 1, end: 2 }, { start: 4, end: 4 }]);
  assert.match(html, /id="compareSearch"/);
  assert.match(html, /id="previousCompareDifference"[^>]*disabled><svg[^]*?<\/svg>Previous block<\/button>/);
  assert.match(app, /for \(let i = active\.start; i <= active\.end; i\+\+\) comparePaneRow\(pane, i\)\.classList\.add\('active-compare-difference'\)/);
});

test('detached dirty submodule guidance keeps one warning with a readable separate action', () => {
  assert.match(app, /class="submodule-guidance"/);
  assert.doesNotMatch(app, /const detachedDirtyBanner/);
  assert.match(app, /Local changes · Detached HEAD/);
  assert.match(css, /\.submodule-guidance > div \{[^}]*flex-direction: column/);
  assert.match(css, /\.submodule-guidance span \{[^}]*white-space: normal/);
  assert.match(css, /\.submodule-guidance button \{[^}]*grid-column: 2;[^}]*white-space: normal/);
  assert.doesNotMatch(css, /\.submodule-guidance (?:strong|span|> div) \{[^}]*overflow: hidden/);
});

test('search labels remain short, with full scope and keyboard help in accessible text', () => {
  const copy = loadFunction('viewSearchCopy');
  assert.equal(copy('explorer').placeholder, 'Filter this folder');
  for (const mode of ['local-drive', 'git', 'history', 'submodule']) {
    assert.equal(copy('commander', mode).placeholder, 'Filter files…');
    assert.match(copy('commander', mode).description, mode === 'local-drive' ? /both local folders/ : /current comparison/);
  }
  assert.equal(copy('graph').placeholder, 'Search history…');
  assert.match(copy('graph').description, /author.*Enter: next.*Shift\+Enter: previous/);
  assert.match(app, /refs\.search\.title = searchCopy\.description/);
  assert.match(app, /refs\.search\.setAttribute\('aria-label', searchCopy\.description\)/);
  assert.match(css, /\.search \{[^}]*flex: 0 0 170px/);
  assert.match(css, /\.search input \{[^}]*min-width: 0/);
  assert.match(css, /\.file-grid \{[^}]*clamp\(150px, 18%, 190px\)/);
});

test('Compare uses two columns even after an empty or collapsed details panel, including narrow windows', () => {
  // Only explicit collapse changes the desktop details width. It must not
  // override the two-column Compare layout, even with its !important rule.
  assert.match(css, /body:not\(\.commander-mode\) \.main-layout\.details-collapsed \{[^}]*grid-template-columns/);
  assert.doesNotMatch(css, /\.details-empty-state[^{}]*\{[^}]*grid-template-columns/);
  assert.match(css, /\.commander-mode \.main-layout \{ grid-template-columns: 244px minmax\(0, 1fr\); \}/);
  assert.match(css, /@media \(max-width: 1180px\) \{ \.commander-mode \.main-layout \{ grid-template-columns: 220px minmax\(0, 1fr\); \} \}/);
  assert.match(css, /\.commander-mode \.details-panel-wrap \{ display: none; \}/);
  assert.match(css, /\.content-head > div:first-child \{[^}]*flex: 1 1 200px/);
  assert.match(css, /\.view-tools \{[^}]*flex: 0 1 auto/);
});

test('visual polish keeps branch names, graph controls and empty details responsive', () => {
  assert.doesNotMatch(css, /\.branch-row\.local-branch:not\(\.active\) \.branch-row-actions \{[^}]*position: absolute/);
  assert.match(css, /\.main-layout \{[^}]*grid-template-columns: 244px minmax\(540px, 1fr\) 300px/);
  assert.match(css, /\.graph-toolbar-row \{/);
  assert.match(app, /class="graph-toolbar-row graph-toolbar-context"/);
  assert.match(app, /class="graph-toolbar-row graph-toolbar-controls"/);
  assert.match(html, /<main class="main-layout details-empty-state">/);
});

test('Full Graph and Branch Story keep one stable toolbar and lane gutter', () => {
  assert.match(app, /const fullGraphPrimary = resolvePrimarySelection\(g\)/);
  assert.match(app, /const widthModel = storyMode \|\| onlyFilteredCommits/);
  assert.match(app, /class="graph-toolbar-meta"/);
  assert.match(app, /class="graph-toolbar-head"/);
  assert.match(app, /class="graph-toolbar-actions"/);
  assert.match(css, /\.graph-toolbar-context \{[^}]*display: grid;[^}]*grid-template-columns:/);
  assert.match(css, /\.primary-branch-picker \{[^}]*grid-template-columns: 72px minmax\(0, 1fr\)/);
});

test('recent repositories disambiguate duplicate names with their parent folder', () => {
  assert.match(app, /const nameCounts = new Map\(\)/);
  assert.match(app, /\$\{parentName\} \/ \$\{repo\.name\}/);
  assert.match(css, /\.recent-repo-btn \{[^}]*max-width: 156px/);
});

test('Explorer initial cycles filtered entries and crosses the display cap without expanding it', () => {
  const names = ['ape', 'beta', 'apple', 'apricot'];
  const entries = names.map(name => ({ name, relative_path: name }));
  const state = { view: 'explorer', repository: {}, entries, selectedEntry: null };
  const row = { focus() {}, scrollIntoView() {} };
  const inside = area => ({ closest: selector => selector.includes(area) ? {} : null });
  const target = inside('#explorerView'), pages = [], renderState = { offset: 0, showAll: false };
  const refs = { search: { value: 'ap' }, fileList: { querySelector: () => row } };
  let overlay = null;
  const ctx = vm.createContext({ state, refs, document: { body: {}, documentElement: {}, querySelector: () => overlay },
    CSS: { escape: s => s }, EXPLORER_DOM_ROW_CAP: 2, EXPLORER_DETAILS_DELAY_MS: 250, explorerRenderState: renderState,
    renderExplorer(offset) { pages.push(offset); renderState.offset = offset; },
    selectEntry(path) { state.selectedEntry = entries.find(e => e.relative_path === path); }, lastExplorerClick: {} });
  vm.runInContext(extractFunction('jumpToExplorerInitial'), ctx);
  const press = (options = {}) => ctx.jumpToExplorerInitial({ key: 'A', target, preventDefault() {}, ...options });
  press({ target: inside('#contentHead') }); assert.equal(state.selectedEntry.name, 'ape');
  press({ ctrlKey: true }); press({ metaKey: true }); press({ target: inside('.sidebar') }); press({ isComposing: true });
  press({ target: inside('input') }); press({ target: { isContentEditable: true } });
  overlay = {}; press(); overlay = null;
  assert.equal(state.selectedEntry.name, 'ape');
  press({ target: inside('#recentReposBar') }); assert.equal(state.selectedEntry.name, 'apple');
  press(); assert.equal(state.selectedEntry.name, 'apricot');
  press({ target: ctx.document.body }); assert.equal(state.selectedEntry.name, 'ape');
  assert.deepEqual(pages, [2, 0]);
});

test('History Enter reuses painted matches and refreshes pending searches or replaced history', () => {
  const graph = {path:'/parent', commits:['a','b','c']};
  let rows = [], paints = 0, selected, marked;
  const state = {view:'graph', graphSearchCurrentId:null};
  const refs = {search:{value:'a'}, graph:{
    querySelectorAll: () => rows,
    querySelector: () => rows.find(row => row.dataset.id === marked),
  }};
  const ctx = vm.createContext({state, refs, lastGraphRenderContext:null, searchTimeout:null,
    activeGraphData: () => graph, clearTimeout(){}, status(){}, selectCommit: id => { selected = id; },
    renderGraph(){
      paints++;
      const query = refs.search.value.toLowerCase();
      ctx.lastGraphRenderContext = {query, sourceCommits:graph.commits, repositoryPath:graph.path};
      rows = graph.commits.filter(id => id.includes(query)).map(id => ({
        dataset:{id}, classList:{add(){marked=id;},remove(){marked=null;}},scrollIntoView(){},
      }));
    },
  });
  vm.runInContext(extractFunction('cyclicSearchMatchId') + '\n' + extractFunction('goToGraphSearchMatch'), ctx);
  graph.commits = ['abc', 'abd', 'cd'];
  ctx.goToGraphSearchMatch(1); assert.equal(selected,'abc');
  ctx.goToGraphSearchMatch(1); assert.equal(selected,'abd');
  ctx.goToGraphSearchMatch(1); assert.equal(selected,'abc');
  ctx.goToGraphSearchMatch(-1); assert.equal(selected,'abd'); assert.equal(paints,1);
  refs.search.value='C'; ctx.goToGraphSearchMatch(-1); assert.equal(selected,'cd'); assert.equal(paints,2);
  graph.commits=['cc']; ctx.goToGraphSearchMatch(1); assert.equal(selected,'cc'); assert.equal(paints,3);
  graph.path='/child'; ctx.goToGraphSearchMatch(1); assert.equal(paints,4);
  refs.search.value='absent'; selected=null; ctx.goToGraphSearchMatch(1); assert.equal(selected,null);
});

test('fast unknown entries remain neutral; only verified local changes get the amber row accent', () => {
  const changed = loadFunction('entryHasKnownChanges');
  for (const kind of ['folder','submodule','file']) {
    assert.equal(changed({kind, status_known:false, tracked:false, status:''}), false);
    assert.equal(changed({kind, status_known:false, tracked:true, status:'M'}), false);
    assert.equal(changed({kind, status_known:true, tracked:true, status:''}), false);
    assert.equal(changed({kind, status_known:true, tracked:true, status:'M'}), true);
    assert.equal(changed({kind, status_known:true, tracked:false, status:'??'}), true);
  }
  assert.match(app, /entryHasKnownChanges\(entry\) \? 'has-change'/);
});

test('Recent shows a checkout once without losing distinct parents, submodule contexts or original indices', () => {
  const recentRepos = [
    { name: 'repo', path: '/demo/one/project/repo/' },
    { name: 'repo', path: '/demo/one/project/repo' },
    { name: 'repo', path: '/demo/two/project/repo' },
    { name: 'repo', path: '/demo/one/project/repo/', origin: { parentName: 'project', parentPath: '/demo/one/project', submodulePath: 'repo' } },
  ];
  const list = { querySelectorAll: () => [] };
  vm.runInNewContext(['recentRepoKey', 'syncRecentFolderIssues', 'renderRecentRepos'].map(extractFunction).join('\n') + '\nrenderRecentRepos();', {
    recentRepos, $: () => list, esc: String, originForRecentRepo: repo => repo.origin,
  });
  assert.match(list.innerHTML, />one \/ project \/ repo</);
  assert.match(list.innerHTML, />two \/ project \/ repo</);
  assert.match(list.innerHTML, /Submodule of project/);
  assert.deepEqual([...list.innerHTML.matchAll(/data-recent-index="(\d+)"/g)].map(m => m[1]), ['0', '2', '3']);
  assert.equal(recentRepos.length, 4);
});

function recentHarness(recentRepos) {
  const calls = [], writes = [], bar = { hidden: false }, list = { querySelectorAll: () => [] };
  let now = 15;
  const context = vm.createContext({
    recentRepos, originForRecentRepo: repo => repo.origin,
    localStorage: { setItem(key, value) { writes.push([key, JSON.parse(value)]); } },
    performance: { now: () => now },
    $: selector => selector === '#recentReposBar' ? bar : list, esc: String,
    invoke: (command, args) => new Promise((resolve, reject) => calls.push({ command, args, resolve, reject })),
  });
  vm.runInContext(app.slice(app.indexOf('const recentFolderIssues ='), app.indexOf("$('#recentReposList').addEventListener(")) +
    '\nglobalThis.issues = recentFolderIssues;', context);
  return { context, calls, writes, list, bar, advance: ms => { now += ms; } };
}

test('Recent checks at most ten folders in one request and never persists a missing flag or prunes entries', async () => {
  const items = Array.from({ length: 11 }, (_, i) => ({ path: '/repo-' + i, name: String(i) }));
  const h = recentHarness(items);
  const check = h.context.checkRecentFolders();
  assert.equal(h.calls[0].command, 'check_recent_folders');
  assert.equal(h.calls[0].args.paths.length, 10);
  h.advance(61000); await h.context.checkRecentFolders(); assert.equal(h.calls.length, 1, 'no overlap');
  const current = items[0] = { ...items[0] }; // Reopened successfully while the old check ran.
  const second = items[1];
  items.reverse();
  h.calls[0].resolve(['stale', 'Access denied to the selected folder', ...Array(8).fill(null)]);
  await check;
  assert.equal(h.context.issues.get(current), undefined);
  assert.match(h.context.issues.get(second), /Access denied/);
  const failed = h.context.checkRecentFolders(); h.calls[1].reject(new Error('offline')); await failed;
  assert.match(h.context.issues.get(second), /Access denied/);
  await h.context.checkRecentFolders(); assert.equal(h.calls.length, 2, 'throttled');
  h.advance(61000); h.bar.hidden = true;
  await h.context.checkRecentFolders(); assert.equal(h.calls.length, 2, 'no work for a hidden bar');
  h.bar.hidden = false;
  const success = h.context.checkRecentFolders(); h.calls[2].resolve(Array(10).fill(null)); await success;
  assert.equal(h.context.issues.get(second), undefined);
  assert.equal(items.length, 11); assert.deepEqual(h.writes, []);
});

test('removing a Recent shortcut only updates the list, preserves other submodule contexts and hides the empty bar', async () => {
  const child = { path: 'D:\\repo\\lib', name: 'lib', origin: { parentPath: 'D:\\repo\\', submodulePath: 'lib', openedAt:'yesterday' } };
  const sibling = { ...child, origin: { ...child.origin, parentPath: 'D:\\other' } };
  const items = [child, { ...child, path: child.path + '\\', origin: { ...child.origin, openedAt:'today' } }, sibling, { path: child.path, name: child.name }];
  const h = recentHarness(items);
  h.context.removeRecentRepo(child);
  assert.deepEqual(items, [sibling, { path: child.path, name: child.name }]);
  assert.deepEqual(h.writes, [['recentRepos', items]]);
  assert.equal(h.bar.hidden, false);
  assert.match(h.list.innerHTML, /Remove from Recent only/);
  h.context.removeRecentRepo(sibling);
  h.context.removeRecentRepo(items[0]);
  assert.deepEqual(items, []); assert.equal(h.bar.hidden, true); assert.equal(h.list.innerHTML, '');
  assert.equal(h.calls.length, 0);
});

test('a failed open of a missing Recent folder is retryable, suppresses sensitive data in logs and does not probe Git again', async () => {
  const item = { name: 'repo', path: '/PRIVATE/project' };
  const h = recentHarness([item]), errors = [], logs = [];
  Object.assign(h.context, { repoOpenGeneration: 1, rememberComparisonSession() {}, flushPendingTogglesNow: async () => {},
    status() {}, jsPerfLog: text => logs.push(text), handleError: err => errors.push(err) });
  vm.runInContext(extractFunction('diagnosticErrorCategory') + '\n' + app.slice(app.indexOf('async function openRepositoryFast('), app.indexOf('async function completeRepositoryOpenStatus(')), h.context);
  const pending = h.context.openRepositoryFast(item.path, { recent: item });
  await new Promise(resolve => setImmediate(resolve));
  h.calls[0].reject('The selected folder does not exist');
  await pending;
  assert.equal(h.context.issues.get(item), 'The selected folder does not exist');
  assert.deepEqual(errors, ['The selected folder does not exist']);
  assert.doesNotMatch(JSON.stringify(logs), /PRIVATE/);
  assert.match(JSON.stringify(logs), /category=folder-missing/);
  assert.equal(h.calls.length, 1); assert.deepEqual(h.writes, []);
});
