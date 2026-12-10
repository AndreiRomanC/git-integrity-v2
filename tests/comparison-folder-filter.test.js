const test = require('node:test');
const assert = require('node:assert/strict');
const {comparisonViewRows, createComparisonAuthorCache, scopedComparisonAuthorContext, comparisonAuthorPartition} = require('../frontend/comparison-authors.js');

const entry = (path, kind = 'file') => ({relative_path:path, kind});
const row = (path, kind = 'file', status = 'modified') => ({relative_path:path, name:path.split('/').at(-1), status, local:entry(path,kind), remote:entry(path,kind)});
const paths = rows => rows.map(r => r.relative_path);
const view = (rows, terms, extra = {}, model = null) => comparisonViewRows(rows, rows, model, {flat:true, folderTerms:terms, ...extra});

test('folder keywords are optional, case-insensitive OR substrings, never filename matches', () => {
  const rows = [row('work/DEM/i/a.c'), row('work/farm/sub/b.c'), row('work/diagcom/c.c'), row('src/dem.c'), row('farm.c'), row('work/dem_extra/readme')];
  assert.deepEqual(view(rows, []).rows, rows);
  assert.deepEqual(paths(view(rows, [' dem ', 'FARM']).rows), ['work/DEM/i/a.c','work/farm/sub/b.c','work/dem_extra/readme']);
  assert.deepEqual(view(rows, ['missing']).rows, []);
  assert.deepEqual(view(rows, ['dem'], {flat:false}).rows, rows, 'hidden filters never affect Drill-down');
});

test('one-sided files, Windows paths, and renamed paths match their actual folders', () => {
  const added = {...row('work/dem/new.c'), local:null, status:'remote-only'};
  const deleted = {...row('work/farm/old.c'), remote:null, status:'local-only'};
  const renamed = {...row('work/other/new.c'), local:entry('work/diagcom/old.c')};
  const win = row('work\\DEM\\src\\item.c');
  const root = row('diagcom.c');
  assert.deepEqual(view([added,deleted,renamed,win,root], ['dem','farm','diagcom']).rows, [added,deleted,renamed,win]);
  const reversed = {...renamed,local:renamed.remote,remote:renamed.local};
  assert.deepEqual(view([reversed], ['diagcom']).rows, [reversed]);
});

test('submodule directories qualify by their own name, including folder conversions', () => {
  const pointer = row('work/errm_dem','submodule');
  const conversion = {...row('work/farm','folder','type-changed'),remote:entry('work/farm','submodule')};
  const file = row('work/dem');
  assert.deepEqual(view([pointer,conversion,file], ['dem','farm']).rows, [pointer,conversion]);
});

test('folder, author, change-type and search filters intersect without altering original rows', async () => {
  const rows = [row('work/dem/a.c'), row('work/dem/b.c','file','local-only'),row('work/farm/a.c'),row('src/other.c')];
  const original = JSON.stringify(rows);
  const cache = createComparisonAuthorCache(async () => [{key:'alice',paths:[rows[0].relative_path,rows[2].relative_path]}]);
  const model = cache.get(scopedComparisonAuthorContext({repositoryPath:'/repo',leftRevision:'a',rightRevision:'b'}, rows));
  await cache.load(model); cache.select(model,'alice');
  const result = view(rows, ['dem'], {query:'.c',filter:'modified'}, model);
  assert.deepEqual(result.rows, [rows[0]]);
  assert.equal(result.rows[0], rows[0], 'diff opens the exact unmodified source record');
  assert.equal(JSON.stringify(rows), original);
});

test('strict summary and excluded rows use the same folder-filtered population', () => {
  const rows = [row('dem/a.c'),row('dem/b.c'),row('farm/c.c')];
  const model = {mode:'touched',selected:'alice',directOnly:true,authors:[{key:'alice',paths:paths(rows)}],paths:new Set(['dem/a.c']),
    strictResult:{result:{paths:['dem/a.c'],no_contribution_paths:['dem/b.c','farm/c.c']}}};
  const result = view(rows,['dem'],{},model);
  const counts = comparisonAuthorPartition(result.candidates,model);
  assert.equal(counts.total,2); assert.equal(counts.shown,1); assert.equal(counts.excluded,1);
  assert.deepEqual(counts.noContribution.map(item => item.row), [rows[1]]);
});

test('changing folder keywords reuses author scope/history and keeps complete diff records', async () => {
  let calls = 0;
  const rows = [row('dem/a.c'),row('farm/b.c')];
  const cache = createComparisonAuthorCache(async () => { calls++; return [{key:'alice',paths:paths(rows)}]; });
  const context = {repositoryPath:'/repo',leftRevision:'a',rightRevision:'b'};
  const model = cache.get(scopedComparisonAuthorContext(context,rows)); await cache.load(model); cache.select(model,'alice');
  for (const terms of [['dem'],['farm'],['dem','farm'],[]]) {
    const current = cache.get(scopedComparisonAuthorContext(context,rows));
    assert.equal(current,model); await cache.load(current);
    for (const item of view(rows,terms,{},current).rows) assert.ok(rows.includes(item));
  }
  assert.equal(calls,1);
});

test('suggestion deletion is persistent, never activates a filter, and deleted defaults can be added again', () => {
  const {createComparisonFolderFilter}=require('../frontend/comparison-folder-filter.js');
  const original=global.document;
  const doc={activeElement:null,addEventListener(){}};
  class Element {
    constructor(tag){this.tag=tag;this.children=[];this.attrs={};this.listeners={};this.classList={toggle(){}};}
    setAttribute(k,v){this.attrs[k]=v;}
    addEventListener(k,fn){this.listeners[k]=fn;}
    append(...children){for(const child of children){child.parentNode=this;this.children.push(child);}}
    insertBefore(child){this.append(child);}
    replaceChildren(){this.children.forEach(c=>c.parentNode=null);this.children=[];}
    querySelector(){return null;}
    contains(node){return node===this||this.children.some(c=>c.contains(node));}
    focus(){doc.activeElement=this;}
    fire(name){this.listeners[name]?.({target:this,stopPropagation(){},preventDefault(){}});}
  }
  doc.createElement=tag=>new Element(tag);global.document=doc;
  const saved=new Map(),storage={getItem:k=>saved.get(k)||null,setItem:(k,v)=>saved.set(k,v)};
  const all=root=>[root,...root.children.flatMap(all)];
  const find=(root,label)=>all(root).find(n=>n.attrs['aria-label']===label);
  let changes=0;
  const mount=()=>{const root=new Element('div'),control=createComparisonFolderFilter(()=>changes++,storage);control.render(root,true);return{root,control};};
  try {
    saved.set('comparisonFolderKeywords',JSON.stringify(['dem','errm']));
    let {root,control}=mount();
    for(const term of ['dem','errm','fim'])assert.ok(find(root,`Add folder filter “${term}”`));
    assert.equal(find(root,'Add folder filter “farm”'),undefined,'upgrading preserves the existing custom vocabulary');
    assert.deepEqual(control.activeTerms(),[],'adding a suggestion never activates filtering');
    find(root,'Delete suggestion “fim”').fire('click');
    ({root,control}=mount());assert.equal(find(root,'Add folder filter “fim”'),undefined,'removed fim must not reappear after restart');
    assert.deepEqual(JSON.parse(saved.get('comparisonFolderKeywords')),['dem','errm']);
    saved.clear();saved.set('comparisonFolderKeywords','[]');
    ({root,control}=mount());assert.equal(find(root,'Add folder filter “fim”'),undefined,'upgrading keeps an explicitly empty vocabulary empty');
    saved.clear();({root,control}=mount());
    assert.ok(find(root,'Add folder filter “dem”'));
    for(const term of ['dem','farm','diagcom','fim'])find(root,`Delete suggestion “${term}”`).fire('click');
    assert.equal(changes,0);assert.deepEqual(control.activeTerms(),[]);
    assert.deepEqual(JSON.parse(saved.get('comparisonFolderKeywords')),[]);
    ({root,control}=mount());assert.equal(find(root,'Add folder filter “dem”'),undefined,'saved empty suggestions must not restore defaults');
    const input=find(root,'New folder keyword');input.value='DEM';find(root,'Add and activate folder filter').fire('click');
    assert.deepEqual(control.activeTerms(),['dem']);assert.equal(changes,1);
    const snapshot=control.snapshot();control.restore({selected:['farm','dem'],active:['farm','not-selected']});
    assert.deepEqual(control.activeTerms(),['farm']);assert.equal(changes,1,'restoring a session does not start another comparison');
    control.restore(snapshot);assert.deepEqual(control.activeTerms(),['dem']);
    find(root,'Remove folder filter “dem”').fire('click');assert.deepEqual(control.activeTerms(),[]);assert.equal(changes,2);
    assert.ok(find(root,'Add folder filter “dem”'),'removing an active tag still leaves its suggestion');
    ({root,control}=mount());assert.deepEqual(control.activeTerms(),[],'suggestions never start as active filters');assert.ok(find(root,'Delete suggestion “dem”'));
    find(root,'Delete suggestion “dem”').fire('click');assert.equal(changes,2);
    ({root}=mount());assert.equal(find(root,'Add folder filter “dem”'),undefined);
  } finally {global.document=original;}
});


test('parent includes all depths; child selection narrows it while siblings combine',()=>{
  const rows=['dem/root','dem/config/a','dem/config/deep/b','dem/generated/c','dem/other/d','fim/src/e','elsewhere/config/f'].map(p=>row(p));
  assert.deepEqual(paths(view(rows,['dem']).rows),rows.slice(0,5).map(r=>r.relative_path));
  assert.deepEqual(paths(view(rows,['dem','config']).rows),['dem/config/a','dem/config/deep/b']);
  assert.deepEqual(paths(view(rows,['config','dem']).rows),['dem/config/a','dem/config/deep/b']);
  assert.deepEqual(paths(view(rows,['dem','config','generated']).rows),['dem/config/a','dem/config/deep/b','dem/generated/c']);
  assert.deepEqual(paths(view(rows,['dem','config','fim']).rows),['dem/config/a','dem/config/deep/b','fim/src/e']);
  assert.deepEqual(paths(view(rows,['dem','fim']).rows),rows.slice(0,6).map(r=>r.relative_path));
});

test('hierarchy uses full population before search/type/author and does not broaden when results are empty',()=>{
  const rows=[row('dem/a','file','modified'),row('dem/config/b','file','remote-only'),row('other/config/c')];
  assert.deepEqual(view(rows,['dem','config'],{filter:'modified'}).rows,[]);
  assert.deepEqual(view(rows,['dem','config'],{query:'dem/a'}).rows,[]);
  assert.deepEqual(view(rows,['dem','config'],{}, {mode:'direct',paths:new Set(['dem/a'])}).rows,[]);
});

test('explicit nested paths, Windows separators and reversed endpoints keep descendant scope',()=>{
  const rows=[row('work/dem/config/x/y/file'),row('work/dem/other/file'),row('work/dem/config.txt'),row('work/fim/config/file')];
  const terms=['dem','work\\dem\\config'];
  assert.deepEqual(paths(view(rows,terms).rows),['work/dem/config/x/y/file']);
  assert.deepEqual(paths(view(rows.map(r=>({...r,local:r.remote,remote:r.local})),terms).rows),['work/dem/config/x/y/file']);
});

 test('an explicit child with no differences does not fall back to its broad parent',()=>{
 const rows=[row('dem/root'),row('dem/other/f')];
 assert.deepEqual(view(rows,['dem','dem/config']).rows,[]);
 });
