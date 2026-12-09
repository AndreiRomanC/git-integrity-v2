const test = require('node:test');
const assert = require('node:assert/strict');
const { localPath, remoteUrl, render } = require('../frontend/submodule-location');

test('local location preserves native Windows, UNC and Mac paths including spaces', () => {
  assert.equal(localPath('D:\\aq4-int\\project\\', 'work/asw/errm'), 'D:\\aq4-int\\project\\work\\asw\\errm');
  assert.equal(localPath('d:/project', 'work\\module'), 'd:\\project\\work\\module');
  assert.equal(localPath('\\\\server\\share\\repo', 'module'), '\\\\server\\share\\repo\\module');
  assert.equal(localPath('/Users/andrei/My Project/', 'work/module'), '/Users/andrei/My Project/work/module');
  assert.equal(localPath('/', 'module'), '/module');
  assert.equal(localPath('', 'module'), '', 'do not invent an installed path without repository context');
});

test('remote inspection uses the repository URL, never the parent checkout or module cache', () => {
  assert.equal(remoteUrl({ clone_url: 'https://git.example/eng/module.git', html_url: 'https://git.example/eng/module', repositoryPath: '/parent' }), 'https://git.example/eng/module.git');
  assert.equal(remoteUrl({ html_url: 'https://git.example/eng/module' }), 'https://git.example/eng/module');
  assert.equal(remoteUrl({ repositoryPath: 'd:/temp/GitDrillDown/github-module-cache/module.git' }), '');
});

test('copy always uses the complete displayed location and rerender replaces the previous target', () => {
  const previous = global.document;
  const node = () => ({ children: [], classList: { add() {} }, attrs: {}, handlers: {},
    replaceChildren() { this.children = []; }, append(...children) { this.children.push(...children); },
    setAttribute(k,v) { this.attrs[k] = v; }, addEventListener(k,v) { this.handlers[k] = v; } });
  global.document = { createElement: node };
  try {
    const container = node(), copied = [];
    const full = '/project/' + 'long & <name> '.repeat(30) + '/module';
    render(container, full, 'Local path', value => copied.push(value));
    assert.equal(container.children[0].textContent, full);
    assert.equal(container.children[0].innerHTML, undefined, 'path is literal text, not markup');
    assert.equal(container.children[0].title, `Local path: ${full}`);
    assert.equal(container.children[1].attrs['aria-label'], 'Copy local path');
    let stopped = 0;
    container.children[1].handlers.click({ stopPropagation() { stopped++; } });
    render(container, 'https://git.example/other.git', 'Repository URL', value => copied.push(value));
    container.children[1].handlers.click({ stopPropagation() { stopped++; } });
    assert.deepEqual(copied, [full, 'https://git.example/other.git']); assert.equal(stopped, 2);
    render(container, '', 'Local path', () => assert.fail());
    assert.equal(container.hidden, true); assert.equal(container.children.length, 0);
  } finally { global.document = previous; }
});
