const test = require('node:test');
const assert = require('node:assert/strict');
const { create, displayEncoding, formatBytes, nativeChildPath, nativeParentPath } = require('../frontend/local-drive.js');

test('Local Drive formats copy summaries without filesystem or backend work', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB');
});

test('Local Drive explains common Windows text encodings', () => {
  assert.equal(displayEncoding('utf-16le'), 'UTF-16 LE');
  assert.equal(displayEncoding('windows-1252'), 'Windows-1252 / ANSI');
});

test('Local Drive derives a useful left pane from macOS, Linux and Windows repository paths', () => {
  assert.equal(nativeParentPath('/Users/andrei/repos/project'), '/Users/andrei/repos');
  assert.equal(nativeParentPath('D:\\work\\project'), 'D:\\work');
  assert.equal(nativeParentPath('D:\\'), '');
  assert.equal(nativeParentPath('/'), '');
});

test('Local Drive displays missing comparison paths with the native separator', () => {
  assert.equal(nativeChildPath('/work/left', 'nested/file.txt'), '/work/left/nested/file.txt');
  assert.equal(nativeChildPath('D:\\work\\right', 'nested/file.txt'), 'D:\\work\\right\\nested\\file.txt');
  assert.equal(nativeChildPath('/work/left', ''), '/work/left');
});

function classList() { return { toggle() {} }; }

function fakeNode() {
  const listeners = {};
  return {
    listeners, dataset: {}, hidden: false, disabled: false, open: false, value: '', textContent: '', innerHTML: '', title: '',
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener(type, callback) { listeners[type] = callback; },
    insertAdjacentHTML(_position, html) { this.innerHTML += html; },
    showModal() { this.open = true; },
    close() { this.open = false; },
    focus() {},
  };
}

function fakeComparisonDocument() {
  const ids = [
    'downloadLocalDriveComparison', 'downloadLocalFolderComparison',
    'localDriveCompareDialog', 'localDriveCompareSummary', 'localDriveCompareLeftPath', 'localDriveCompareRightPath',
    'localDriveDiffView', 'localDriveDiffRows', 'localDriveMergeEditors', 'localDriveCompareLeftContent',
    'localDriveCompareRightContent', 'showLocalDriveDiff', 'editLocalDriveDiff', 'copyAllLocalDriveRight',
    'localDriveAlignedEditors', 'localDriveResultPreview', 'localDriveResultStats', 'undoLocalDriveResult',
    'previousLocalDriveDifference', 'nextLocalDriveDifference', 'localDriveComparisonRules',
    'localDriveCompareSearch', 'localDriveCompareSearchStatus', 'previousLocalDriveSearch', 'nextLocalDriveSearch',
    'resetLocalDriveResult', 'saveLocalDriveCompareLeft', 'saveLocalDriveCompareRight', 'localDriveCompareState',
    'closeLocalDriveCompare', 'cancelLocalDriveCompare',
    'localFolderMergeDialog', 'localFolderMergeTitle', 'localFolderMergeSummary', 'localFolderCompareMode', 'localFolderGuidedMode',
    'localFolderDirectionWrap', 'localFolderMergeDirection', 'ignoreLocalFolderSubmodules',
    'localFolderMergeLeftPath', 'localFolderMergeRightPath', 'localFolderQueueHint',
    'localFolderMergeCounts', 'localFolderMergeRows', 'localFolderPreviewTitle', 'localFolderPreviewStatus',
    'localFolderPreviewContent', 'localFolderMergeState', 'rescanLocalFolderMerge', 'skipLocalFolderMergeFile',
    'reviewLocalFolderMergeFile', 'applyLocalFolderMergeFile', 'closeLocalFolderMerge', 'cancelLocalFolderMerge',
  ];
  const nodes = Object.fromEntries(ids.map(id => [id, fakeNode()]));
  nodes.ignoreLocalFolderSubmodules.checked = true;
  nodes.localFolderMergeDirection.value = 'left-to-right';
  return {
    nodes,
    querySelector(selector) { return nodes[selector.replace(/^#/, '')] || null; },
    addEventListener() {},
  };
}

function fakeLocalDriveDom() {
  const listeners = {};
  const shortcuts = Object.fromEntries(['compare', 'view', 'edit', 'copy', 'move', 'mkdir', 'trash', 'folder-compare', 'folder-merge'].map(action => [action, { setAttribute() {} }]));
  function pane(side) {
    const path = { textContent: '', title: '' };
    const refresh = { disabled: false };
    const list = { innerHTML: '' };
    return {
      dataset: { driveSide: side }, classList: classList(), entryButtons: [],
      querySelector(selector) {
        if (selector === '[data-drive-path]') return path;
        if (selector === '[data-drive-action="refresh"]') return refresh;
        if (selector === '[data-drive-list]') return list;
        return null;
      },
      querySelectorAll(selector) { return selector === '[data-drive-entry]' ? this.entryButtons : []; },
    };
  }
  const panes = { left: pane('left'), right: pane('right') };
  const root = {
    hidden: false,
    querySelector(selector) {
      const side = selector.match(/data-drive-side="(left|right)"/)?.[1];
      if (side) return panes[side];
      const shortcut = selector.match(/data-drive-shortcut="([^"]+)"/)?.[1];
      return shortcut ? shortcuts[shortcut] : null;
    },
    addEventListener(type, callback) { listeners[type] = callback; },
  };
  return { root, panes, listeners };
}

test('F5 copies the selected item from the active right pane into the left pane', async () => {
  const dom = fakeLocalDriveDom();
  const calls = [];
  const invoke = async (command, args) => {
    calls.push({ command, args });
    if (command === 'list_local_directory' && args.path === '/repo') {
      return { path: '/repo', parent: '/work', entries: [{ name: 'a.txt', path: '/repo/a.txt', kind: 'file', size: 1, modified: 0 }] };
    }
    if (command === 'list_local_directory') return { path: args.path, parent: '/', entries: [] };
    if (command === 'copy_local_item') return { destination: '/work/a.txt', files: 1, directories: 0, bytes: 1 };
    throw new Error(`Unexpected command ${command}`);
  };
  const workspace = create({ root: dom.root, document: { querySelector: () => null, addEventListener() {} }, invoke, confirm: async () => true });
  await workspace.activate('/repo');

  const entryButton = { dataset: { driveEntry: '0' }, classList: classList() };
  dom.panes.right.entryButtons = [entryButton];
  dom.listeners.click({ target: { closest: selector => selector === '[data-drive-side]' ? dom.panes.right : selector === '[data-drive-entry]' ? entryButton : null } });
  const shortcut = { dataset: { driveShortcut: 'copy' } };
  dom.listeners.click({ target: { closest: selector => selector === '[data-drive-shortcut]' ? shortcut : null } });
  await new Promise(resolve => setImmediate(resolve));

  const copy = calls.find(call => call.command === 'copy_local_item');
  assert.deepEqual(copy.args, { sourcePath: '/repo/a.txt', destinationDirectory: '/work' });
});

test('Local Drive can sync the right pane to the current repository folder without changing the left pane', async () => {
  const dom = fakeLocalDriveDom();
  const calls = [];
  const invoke = async (command, args) => {
    calls.push({ command, args });
    if (command === 'list_local_directory' && args.path === '/repo') return { path: '/repo', parent: '/work', entries: [] };
    if (command === 'list_local_directory' && args.path === '/work') return { path: '/work', parent: '/', entries: [] };
    if (command === 'list_local_directory' && args.path === '/repo/src/module') return { path: '/repo/src/module', parent: '/repo/src', entries: [] };
    throw new Error(`Unexpected command ${command}`);
  };
  const workspace = create({ root: dom.root, document: { querySelector: () => null, addEventListener() {} }, invoke });
  await workspace.activate('/repo');
  await workspace.openRepositoryLocation('/repo', 'src/module');

  assert.equal(calls.filter(call => call.command === 'list_local_directory').at(-1).args.path, '/repo/src/module');
  assert.equal(dom.panes.right.querySelector('[data-drive-path]').textContent, '/repo/src/module');
  assert.equal(dom.panes.left.querySelector('[data-drive-path]').textContent, '/work');
});

test('downloads preserve both loaded local texts and encoding without rereading or saving', async () => {
  const dom = fakeLocalDriveDom(), document = fakeComparisonDocument();
  const calls = [], exports = [];
  const workspace = create({ root: dom.root, document, diff: require('../frontend/local-diff.js'),
    exportSnapshots: async (name, sources) => exports.push({name,sources}),
    invoke: async (command, args) => {
      calls.push(command);
      if (command === 'list_local_directory') return {path:args.path,parent:args.path === '/repo' ? '/work' : '/',entries:[{name:'same.txt',path:`${args.path}/same.txt`,kind:'file'}]};
      if (command === 'read_local_text_file') return {content:args.path.startsWith('/repo') ? 'right\r\n' : 'left\r\n',encoding:'utf-16le',fingerprint:'loaded'};
      if (command === 'compare_local_directories') return {left_root:'/work',right_root:'/repo',counts:{},entries:[]};
      throw Error(command);
    },
  });
  await workspace.activate('/repo');
  for (const side of ['left','right']) {
    const row = {dataset:{driveEntry:'0'},classList:classList()}; dom.panes[side].entryButtons=[row];
    dom.listeners.click({target:{closest:s=>s==='[data-drive-side]'?dom.panes[side]:s==='[data-drive-entry]'?row:null}});
  }
  function shortcut(action) { dom.listeners.click({target:{closest:s=>s==='[data-drive-shortcut]'?{dataset:{driveShortcut:action}}:null}}); }
  shortcut('compare'); await new Promise(r=>setImmediate(r));
  const before = calls.length;
  await document.nodes.downloadLocalDriveComparison.listeners.click();
  assert.equal(calls.length,before);
  assert.deepEqual(exports[0].sources,[
    {kind:'text',name:'same.txt',content:'left\r\n',encoding:'utf-16le'},
    {kind:'text',name:'same.txt',content:'right\r\n',encoding:'utf-16le'},
  ]);
  document.nodes.copyAllLocalDriveRight.listeners.click();
  await document.nodes.downloadLocalDriveComparison.listeners.click();
  assert.equal(exports[1].sources[1].content,'left\r\n','prepared edits are exported without saving originals');
  document.nodes.localDriveCompareDialog.close();
  shortcut('folder-compare'); await new Promise(r=>setImmediate(r));
  await document.nodes.downloadLocalFolderComparison.listeners.click();
  assert.deepEqual(exports[2].sources,[{kind:'local',path:'/work'},{kind:'local',path:'/repo'}]);
  assert.equal(calls.some(command=>command.startsWith('write_')||command.startsWith('copy_')),false);
});

test('F2 compares the selected file from each pane with two reads and no filesystem mutation', async () => {
  const dom = fakeLocalDriveDom();
  const document = fakeComparisonDocument();
  const calls = [];
  const invoke = async (command, args) => {
    calls.push({ command, args });
    if (command === 'list_local_directory' && args.path === '/repo') {
      return { path: '/repo', parent: '/work', entries: [{ name: 'same.txt', path: '/repo/same.txt', kind: 'file', size: 4, modified: 0 }] };
    }
    if (command === 'list_local_directory' && args.path === '/work') {
      return { path: '/work', parent: '/', entries: [{ name: 'same.txt', path: '/work/same.txt', kind: 'file', size: 4, modified: 0 }] };
    }
    if (command === 'read_local_text_file') return { path: args.path, content: 'same\n', bytes: 5 };
    throw new Error(`Unexpected command ${command}`);
  };
  const workspace = create({ root: dom.root, document, invoke, diff: require('../frontend/local-diff.js') });
  await workspace.activate('/repo');

  for (const side of ['left', 'right']) {
    const entryButton = { dataset: { driveEntry: '0' }, classList: classList() };
    dom.panes[side].entryButtons = [entryButton];
    dom.listeners.click({ target: { closest: selector => selector === '[data-drive-side]' ? dom.panes[side] : selector === '[data-drive-entry]' ? entryButton : null } });
  }
  const shortcut = { dataset: { driveShortcut: 'compare' } };
  dom.listeners.click({ target: { closest: selector => selector === '[data-drive-shortcut]' ? shortcut : null } });
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(calls.filter(call => call.command === 'read_local_text_file').map(call => call.args.path), ['/work/same.txt', '/repo/same.txt']);
  assert.equal(calls.some(call => call.command === 'write_local_text_file'), false);
  assert.match(document.nodes.localDriveCompareSummary.textContent, /^Identical text/);
  assert.equal(document.nodes.localDriveCompareDialog.open, true);
});

test('file comparison searches both sides and navigates complete changed blocks', async () => {
  const dom = fakeLocalDriveDom();
  const document = fakeComparisonDocument();
  document.nodes.localDriveComparisonRules.value = 'exact';
  const invoke = async (command, args) => {
    if (command === 'list_local_directory') return { path: args.path, parent: '/', entries: [{ name: 'file.txt', path: `${args.path}/file.txt`, kind: 'file' }] };
    if (command === 'read_local_text_file') return args.path === '/repo/file.txt'
      ? { content: 'same\nneedle right\nright block\nsame again\nlast right\n', encoding: 'utf-8' }
      : { content: 'same\nneedle left\nleft block\nsame again\nlast left\n', encoding: 'utf-8' };
    throw new Error(command);
  };
  const workspace = create({ root: dom.root, document, invoke, diff: require('../frontend/local-diff.js') });
  await workspace.activate('/repo');
  for (const side of ['left', 'right']) {
    const row = { dataset: { driveEntry: '0' }, classList: classList() };
    dom.panes[side].entryButtons = [row];
    dom.listeners.click({ target: { closest: selector => selector === '[data-drive-side]' ? dom.panes[side] : selector === '[data-drive-entry]' ? row : null } });
  }
  dom.listeners.click({ target: { closest: selector => selector === '[data-drive-shortcut]' ? { dataset: { driveShortcut: 'compare' } } : null } });
  await new Promise(resolve => setImmediate(resolve));

  const makeLine = () => {
    const classes = new Set();
    return {
      classes, lastElementChild: { innerHTML: '', childElementCount: 0 },
      classList: { toggle: (cls, on) => on ? classes.add(cls) : classes.delete(cls), remove: cls => classes.delete(cls), add: cls => classes.add(cls) },
      querySelector: () => null, scrollIntoView() {},
    };
  };
  const lines = Array.from({ length: 3 }, () => Array.from({ length: 6 }, makeLine));
  document.nodes.localDriveDiffRows.children = lines.map(children => ({ firstElementChild: { children } }));
  document.nodes.nextLocalDriveDifference.listeners.click();
  assert.equal(document.nodes.localDriveCompareState.textContent, 'Changed block 1 of 2');
  for (const column of lines) assert.deepEqual(column.map(line => line.classes.has('active-difference')), [false, true, true, false, false, false]);

  document.nodes.localDriveCompareSearch.value = 'needle';
  document.nodes.localDriveCompareSearch.listeners.input();
  for (const pane of [0, 2]) assert.match(lines[pane][1].lastElementChild.innerHTML, /<mark>needle<\/mark>/i);
  assert.equal(document.nodes.localDriveCompareSearchStatus.textContent, '1');
  document.nodes.nextLocalDriveSearch.listeners.click();
  assert.equal(document.nodes.localDriveCompareSearchStatus.textContent, '1/1');
});

test('the comparison line action preserves unrelated result lines and writes only after Save', async () => {
  const dom = fakeLocalDriveDom();
  const document = fakeComparisonDocument();
  document.nodes.localDriveComparisonRules.value = 'exact';
  const calls = [];
  const invoke = async (command, args) => {
    calls.push({ command, args });
    if (command === 'list_local_directory' && args.path === '/repo') {
      return { path: '/repo', parent: '/work', entries: [{ name: 'right.txt', path: '/repo/right.txt', kind: 'file', size: 8, modified: 0 }] };
    }
    if (command === 'list_local_directory' && args.path === '/work') {
      return { path: '/work', parent: '/', entries: [{ name: 'left.bin', path: '/work/left.bin', kind: 'file', size: 8, modified: 0 }] };
    }
    if (command === 'read_local_text_file') return args.path === '/work/left.bin'
      ? { path: args.path, content: 'git-stress seed=', encoding: 'utf-8', fingerprint: 'left-1' }
      : { path: args.path, content: 'git-stress seed=old\nsynthetic git', encoding: 'utf-8', fingerprint: 'right-1' };
    if (command === 'write_local_text_file') return { fingerprint: 'right-2' };
    throw new Error(`Unexpected command ${command}`);
  };
  const workspace = create({ root: dom.root, document, invoke, diff: require('../frontend/local-diff.js') });
  await workspace.activate('/repo');

  const leftButton = { dataset: { driveEntry: '0' }, classList: classList() };
  dom.panes.left.entryButtons = [leftButton];
  dom.listeners.click({ target: { closest: selector => selector === '[data-drive-side]' ? dom.panes.left : selector === '[data-drive-entry]' ? leftButton : null } });
  const rightButton = { dataset: { driveEntry: '0' }, classList: classList() };
  dom.panes.right.entryButtons = [rightButton];
  dom.listeners.click({ target: { closest: selector => selector === '[data-drive-side]' ? dom.panes.right : selector === '[data-drive-entry]' ? rightButton : null } });
  const shortcut = { dataset: { driveShortcut: 'compare' } };
  dom.listeners.click({ target: { closest: selector => selector === '[data-drive-shortcut]' ? shortcut : null } });
  await new Promise(resolve => setImmediate(resolve));

  assert.match(document.nodes.localDriveDiffRows.innerHTML, /data-local-diff-row="0"/);
  const lineButton = { dataset: { localDiffRow: '0' } };
  document.nodes.localDriveDiffRows.listeners.click({ target: { closest: selector => selector === '[data-local-diff-row]' ? lineButton : null } });
  assert.equal(calls.some(call => call.command === 'write_local_text_file'), false, 'preparing a line merge must not write');

  await document.nodes.saveLocalDriveCompareRight.listeners.click();
  const write = calls.find(call => call.command === 'write_local_text_file');
  assert.equal(write.args.path, '/repo/right.txt');
  assert.equal(write.args.content, 'git-stress seed=\nsynthetic git');
  assert.equal(write.args.expectedFingerprint, 'right-1');
});

test('F10 scans current folders and a new left file needs a separate confirmed left-to-right copy', async () => {
  const dom = fakeLocalDriveDom();
  const document = fakeComparisonDocument();
  const calls = [];
  const invoke = async (command, args) => {
    calls.push({ command, args });
    if (command === 'list_local_directory' && args.path === '/right') return { path: '/right', parent: '/left', entries: [] };
    if (command === 'list_local_directory' && args.path === '/left') return {
      path: '/left', parent: '/', entries: [{ name: 'selected-child', path: '/left/selected-child', kind: 'folder', size: 0, modified: 0 }],
    };
    if (command === 'compare_local_directories') return {
      left_root: '/left', right_root: '/right', counts: { same: 3, modified: 0, left_only: 1, right_only: 0, conflicts: 0 },
      entries: [{ relative_path: 'new.txt', left_path: '/left/new.txt', right_path: null, item_kind: 'file', status: 'left-only', left_bytes: 4, right_bytes: 0, reviewable: false }],
    };
    if (command === 'copy_local_merge_file') return { destination: '/right/new.txt', files: 1, directories: 0, bytes: 4 };
    throw new Error(`Unexpected command ${command}`);
  };
  const workspace = create({ root: dom.root, document, invoke, diff: require('../frontend/local-diff.js'), confirm: async () => true });
  await workspace.activate('/right');

  const selectedChild = { dataset: { driveEntry: '0' }, classList: classList() };
  dom.panes.left.entryButtons = [selectedChild];
  dom.listeners.click({ target: { closest: selector => selector === '[data-drive-side]' ? dom.panes.left : selector === '[data-drive-entry]' ? selectedChild : null } });

  const shortcut = { dataset: { driveShortcut: 'folder-merge' } };
  dom.listeners.click({ target: { closest: selector => selector === '[data-drive-shortcut]' ? shortcut : null } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.find(call => call.command === 'compare_local_directories').args, { leftPath: '/left', rightPath: '/right', ignoreSubmodules: true });
  assert.equal(document.nodes.localFolderMergeDialog.open, true);
  assert.equal(calls.some(call => call.command === 'copy_local_merge_file'), false, 'a scan must never write');
  assert.match(document.nodes.localFolderMergeRows.innerHTML, /local-folder-side left only/);
  assert.match(document.nodes.localFolderMergeRows.innerHTML, /local-folder-side right missing/);

  document.nodes.ignoreLocalFolderSubmodules.checked = false;
  await document.nodes.ignoreLocalFolderSubmodules.listeners.change();
  assert.deepEqual(calls.filter(call => call.command === 'compare_local_directories').at(-1).args, {
    leftPath: '/left', rightPath: '/right', ignoreSubmodules: false,
  });

  await document.nodes.applyLocalFolderMergeFile.listeners.click();
  const copy = calls.find(call => call.command === 'copy_local_merge_file');
  assert.deepEqual(copy.args, { leftRoot: '/left', rightRoot: '/right', relativePath: 'new.txt' });
});

test('Guided merge copies a right-only item back to the left with swapped safe roots', async () => {
  const dom = fakeLocalDriveDom();
  const document = fakeComparisonDocument();
  const calls = [];
  const invoke = async (command, args) => {
    calls.push({ command, args });
    if (command === 'list_local_directory' && args.path === '/right') return { path: '/right', parent: '/left', entries: [] };
    if (command === 'list_local_directory' && args.path === '/left') return { path: '/left', parent: '/', entries: [] };
    if (command === 'compare_local_directories') return {
      left_root: '/left', right_root: '/right', counts: { same: 0, modified: 0, left_only: 0, right_only: 1, conflicts: 0, ignored_submodules: 0 },
      entries: [{ relative_path: 'from-right.txt', left_path: null, right_path: '/right/from-right.txt', item_kind: 'file', status: 'right-only', left_bytes: 0, right_bytes: 5, reviewable: true }],
    };
    if (command === 'copy_local_merge_file') return { destination: '/left/from-right.txt', files: 1, directories: 0, bytes: 5 };
    throw new Error(`Unexpected command ${command}`);
  };
  const workspace = create({ root: dom.root, document, invoke, diff: require('../frontend/local-diff.js'), confirm: async () => true });
  await workspace.activate('/right');
  const shortcut = { dataset: { driveShortcut: 'folder-merge' } };
  dom.listeners.click({ target: { closest: selector => selector === '[data-drive-shortcut]' ? shortcut : null } });
  await new Promise(resolve => setImmediate(resolve));

  const row = { dataset: { folderMergeEntry: 'from-right.txt' } };
  document.nodes.localFolderMergeRows.listeners.click({ target: { closest: selector => selector === '[data-folder-merge-entry]' ? row : null } });
  assert.equal(document.nodes.localFolderMergeDirection.value, 'right-to-left');
  await document.nodes.applyLocalFolderMergeFile.listeners.click();
  assert.deepEqual(calls.find(call => call.command === 'copy_local_merge_file').args, {
    leftRoot: '/right', rightRoot: '/left', relativePath: 'from-right.txt',
  });
});

test('Folder Compare is read-only and opens a one-sided text difference against an empty side', async () => {
  const dom = fakeLocalDriveDom();
  const document = fakeComparisonDocument();
  const calls = [];
  const invoke = async (command, args) => {
    calls.push({ command, args });
    if (command === 'list_local_directory' && args.path === '/right') return { path: '/right', parent: '/left', entries: [] };
    if (command === 'list_local_directory' && args.path === '/left') return { path: '/left', parent: '/', entries: [] };
    if (command === 'compare_local_directories') return {
      left_root: '/left', right_root: '/right', counts: { same: 12, modified: 0, left_only: 0, right_only: 1, conflicts: 0, ignored_submodules: 0 },
      entries: [{ relative_path: 'right.txt', left_path: null, right_path: '/right/right.txt', item_kind: 'file', status: 'right-only', left_bytes: 0, right_bytes: 5, reviewable: true }],
    };
    if (command === 'read_local_text_file') return { path: args.path, content: 'right only', encoding: 'utf-8', fingerprint: 'right-1' };
    throw new Error(`Unexpected command ${command}`);
  };
  const workspace = create({ root: dom.root, document, invoke, diff: require('../frontend/local-diff.js') });
  await workspace.activate('/right');
  const shortcut = { dataset: { driveShortcut: 'folder-compare' } };
  dom.listeners.click({ target: { closest: selector => selector === '[data-drive-shortcut]' ? shortcut : null } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(document.nodes.localFolderMergeTitle.textContent, 'Compare folders');

  const row = { dataset: { folderMergeEntry: 'right.txt' } };
  document.nodes.localFolderMergeRows.listeners.click({ target: { closest: selector => selector === '[data-folder-merge-entry]' ? row : null } });
  document.nodes.localFolderMergeRows.listeners.dblclick({ target: { closest: selector => selector === '[data-folder-merge-entry]' ? row : null } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(document.nodes.localDriveCompareDialog.open, true);
  assert.equal(calls.filter(call => call.command === 'read_local_text_file').length, 1, 'only the side that exists is read');
  assert.equal(calls.some(call => call.command === 'write_local_text_file'), false);
  assert.match(document.nodes.localDriveCompareSummary.textContent, /^Read-only/);
});

test('closing a folder scan never leaves the dialog stuck in loading state', async () => {
  const dom = fakeLocalDriveDom();
  const document = fakeComparisonDocument();
  const pendingScans = [];
  let scanCalls = 0;
  const scanResult = {
    left_root: '/left', right_root: '/right',
    counts: { same: 0, modified: 0, left_only: 0, right_only: 0, conflicts: 0, ignored_submodules: 0 },
    entries: [],
  };
  const invoke = async (command, args) => {
    if (command === 'list_local_directory' && args.path === '/right') return { path: '/right', parent: '/left', entries: [] };
    if (command === 'list_local_directory' && args.path === '/left') return { path: '/left', parent: '/', entries: [] };
    if (command === 'compare_local_directories') {
      scanCalls++;
      return new Promise(resolve => pendingScans.push(resolve));
    }
    throw new Error(`Unexpected command ${command}`);
  };
  const workspace = create({ root: dom.root, document, invoke, diff: require('../frontend/local-diff.js') });
  await workspace.activate('/right');
  const shortcut = { dataset: { driveShortcut: 'folder-compare' } };

  dom.listeners.click({ target: { closest: selector => selector === '[data-drive-shortcut]' ? shortcut : null } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(scanCalls, 1);
  document.nodes.closeLocalFolderMerge.listeners.click();
  pendingScans.shift()(scanResult);
  await new Promise(resolve => setImmediate(resolve));

  dom.listeners.click({ target: { closest: selector => selector === '[data-drive-shortcut]' ? shortcut : null } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(scanCalls, 2, 'the next scan must start after a cancelled scan completes');
  pendingScans.shift()(scanResult);
  await new Promise(resolve => setImmediate(resolve));
});

test('immediate save includes the last edit, and typing during the write stays unsaved', async () => {
  const dom = fakeLocalDriveDom(), document = fakeComparisonDocument(), nodes = document.nodes;
  let finishWrite;
  const writes = [];
  const invoke = async (command, args) => {
    if (command === 'list_local_directory') return { path: args.path, parent: '/', entries: [{ name: 'f', path: args.path + '/f', kind: 'file' }] };
    if (command === 'read_local_text_file') return { content: args.path, fingerprint: 'loaded', encoding: 'utf-8' };
    if (command === 'write_local_text_file') {
      writes.push(args);
      return new Promise(resolve => { finishWrite = () => resolve({ fingerprint: 'saved' }); });
    }
    throw Error(command);
  };
  const workspace = create({ root: dom.root, document, invoke, diff: require('../frontend/local-diff.js') });
  await workspace.activate('/repo');
  for (const side of ['left', 'right']) {
    const entry = { dataset: { driveEntry: '0' }, classList: classList() };
    dom.panes[side].entryButtons = [entry];
    dom.listeners.click({ target: { closest: key => key === '[data-drive-side]' ? dom.panes[side] : key === '[data-drive-entry]' ? entry : null } });
  }
  dom.listeners.click({ target: { closest: key => key === '[data-drive-shortcut]' ? { dataset: { driveShortcut: 'compare' } } : null } });
  await new Promise(resolve => setImmediate(resolve));
  nodes.editLocalDriveDiff.listeners.click();
  const field = { dataset: { localLineSide: 'right', row: '0' }, value: 'first edit' };
  const type = () => nodes.localDriveAlignedEditors.listeners.input({ target: { closest: () => field } });
  type();
  const saving = nodes.saveLocalDriveCompareRight.listeners.click();
  assert.equal(writes[0].content, 'first edit');
  field.value = 'second edit'; type(); finishWrite(); await saving;
  assert.equal(nodes.saveLocalDriveCompareRight.disabled, false);
  const again = nodes.saveLocalDriveCompareRight.listeners.click();
  assert.equal(writes[1].content, 'second edit');
  assert.equal(writes[1].expectedFingerprint, 'saved');
  finishWrite(); await again;
  assert.equal(nodes.saveLocalDriveCompareRight.disabled, true);
});

test('following new Explorer folders keeps the left pane and rejects a late older right-folder response', async () => {
  const dom=fakeLocalDriveDom(),pending=[],calls=[];
  const workspace=create({root:dom.root,document:{querySelector:()=>null,addEventListener(){}},invoke:async(command,args)=>{
    calls.push({command,args});
    if(args.path==='/repo/older'||args.path==='/repo/latest')return new Promise(resolve=>pending.push({path:args.path,resolve}));
    return {path:args.path,parent:args.path==='/repo'?'/workspace':'/',entries:[]};
  }});
  await workspace.activate('/repo');calls.length=0;
  const older=workspace.openRepositoryLocation('/repo','older'),latest=workspace.openRepositoryLocation('/repo','latest');
  pending[1].resolve({path:pending[1].path,parent:'/repo',entries:[]});await latest;
  pending[0].resolve({path:pending[0].path,parent:'/repo',entries:[]});await older;
  assert.equal(dom.panes.right.querySelector('[data-drive-path]').textContent,'/repo/latest');
  assert.equal(dom.panes.left.querySelector('[data-drive-path]').textContent,'/workspace');
  assert.deepEqual(calls.map(c=>[c.command,c.args.path]),[['list_local_directory','/repo/older'],['list_local_directory','/repo/latest']]);
});

test('Folder Compare multiselect preserves right-click group and copies only selected paths', async()=>{
 const dom=fakeLocalDriveDom(),calls=[],menus=[];let confirmations=0;
 const entries=['a.bak','b.txt','c.txt'].map(name=>({name,path:'/repo/'+name,kind:'file',size:1,modified:0,git_state:'untracked',candidate_reason:name.endsWith('bak')?'Backup or recovery filename':''}));
 const workspace=create({root:dom.root,document:{querySelector:()=>null,addEventListener(){}},contextMenu:(_,items)=>menus.push(items),confirm:async()=>{confirmations++;return true;},invoke:async(command,args)=>{
  calls.push({command,args});if(command==='list_local_directory')return{path:args.path,parent:args.path==='/repo'?'/other':'/',entries:args.path==='/repo'?entries:[]};if(command==='copy_local_item')return{};throw Error(command);
 }});
 await workspace.activate('/repo');const buttons=entries.map((_,i)=>({dataset:{driveEntry:String(i)},classList:classList(),setAttribute(){}}));dom.panes.right.entryButtons=buttons;
 const click=(i,ctrlKey=false,type='click')=>dom.listeners[type]({ctrlKey,preventDefault(){},target:{closest:selector=>selector==='[data-drive-side]'?dom.panes.right:selector==='[data-drive-entry]'?buttons[i]:null}});
 click(0);click(2,true);click(2,false,'contextmenu');const menu=menus[0];assert.match(menu[0].header,/2 selected/);await menu.find(item=>item.label?.startsWith('Copy')).run();
 assert.equal(confirmations,1);assert.deepEqual(calls.filter(c=>c.command==='copy_local_item').map(c=>c.args.sourcePath),['/repo/a.bak','/repo/c.txt']);
 assert.match(dom.panes.right.querySelector('[data-drive-list]').innerHTML,/untracked/);assert.match(dom.panes.right.querySelector('[data-drive-list]').innerHTML,/Backup/);
});
test('Folder Compare deletion cancellation does not mutate or rescan',async()=>{
 const dom=fakeLocalDriveDom(),calls=[];const workspace=create({root:dom.root,document:{querySelector:()=>null,addEventListener(){}},confirm:async()=>false,invoke:async(command,args)=>{
  calls.push({command,args});if(command==='list_local_directory')return{path:args.path,parent:'/other',entries:args.path==='/repo'?[{name:'a.txt',path:'/repo/a.txt',kind:'file'}]:[]};if(command==='preview_local_deletion')return[{path:'/repo/a.txt',fingerprint:'v1'}];throw Error(command);
 }});await workspace.activate('/repo');const button={dataset:{driveEntry:'0'},classList:classList(),setAttribute(){}};dom.panes.right.entryButtons=[button];
 dom.listeners.click({target:{closest:s=>s==='[data-drive-side]'?dom.panes.right:s==='[data-drive-entry]'?button:null}});
 const shortcut={dataset:{driveShortcut:'trash'}};dom.listeners.click({target:{closest:s=>s==='[data-drive-shortcut]'?shortcut:null}});await new Promise(r=>setImmediate(r));
 assert.deepEqual(calls.map(c=>c.command),['list_local_directory','list_local_directory','preview_local_deletion']);
});
