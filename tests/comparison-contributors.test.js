const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const helpers = require('../frontend/comparison-authors.js');
const {createComparisonAuthorCache, comparisonAuthorMatches, comparisonAuthorMode, comparisonAuthorStrict,
  comparisonAuthorContributors, comparisonContributorEvidence, comparisonAuthorEmptyMessage,
  comparisonAuthorDiagnostic, scopedComparisonAuthorContext} = helpers;
const app = fs.readFileSync(path.join(__dirname, '../frontend/app.js'), 'utf8');
const context = {repositoryPath:'/repo', leftRevision:'start', rightRevision:'end'};
const row = relative_path => ({relative_path, local:{relative_path, kind:'file'}, remote:{relative_path, kind:'file'}});
const rows = [row('src/shared'), row('src/solo'), row('src/other'), row('src/unattributed')];
const witness = (commit, parent = 'base') => ({commit, parent, date:'2026-10-25', direct:true, side:'left', change:'Modified'});
const authors = [
  {key:'email:a@test', name:'Alice', email:'a@test', paths:['src/shared','src/solo'], direct_paths:['src/shared','src/solo'], evidence:{'src/shared':[witness('alice')],'src/solo':[witness('solo')]}},
  {key:'email:b@test', name:'Bob', email:'b@test', paths:['src/shared','src/other'], direct_paths:['src/shared','src/other'], evidence:{'src/shared':[witness('bob')],'src/other':[witness('other')]}},
];
const matching = model => rows.filter(r => comparisonAuthorMatches(r, model)).map(r => r.relative_path);
const esc = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');

function renderer(cache) {
  const controls = new Map();
  // A narrow DOM double: generated markup is asserted separately, while real
  // handlers are bound and exercised (selection, strict toggle, retry, clear).
  const element = {
    html:'',
    set innerHTML(html) { this.html = html; controls.clear(); },
    get innerHTML() { return this.html; },
    insertAdjacentHTML(_, html) { this.html += html; },
    querySelector(selector) {
      const token = selector.startsWith('[') ? selector.slice(1,-1) : 'comparison-author-help';
      if (!this.html.includes(token)) return null;
      if (!controls.has(selector)) controls.set(selector, {
        open:/class="comparison-author-help" open/.test(this.html),
        listeners:{}, value:'',
        addEventListener(name, fn) { this.listeners[name] = fn; },
        fire(name, target = this) { return this.listeners[name]({target}); },
        insertAdjacentHTML:(_, html) => { element.html += html; },
      });
      return controls.get(selector);
    },
  };
  const container = {classList:{toggle(){}}, querySelector:() => element};
  const h = {...helpers, comparisonAuthorCache:cache, esc, state:{view:'commander'}, renders:0, logs:[],
    renderCommander() { h.renders++; }, jsPerfLog(message) { h.logs.push(message); },
    flatCompareRowHtml:r => `<button data-row="${esc(r.relative_path)}">${esc(r.relative_path)}</button>`};
  vm.createContext(h);
  vm.runInContext(app.slice(app.indexOf('function comparisonEvidenceRowHtml('), app.indexOf('function logComparisonAuthorDisplay(')), h);
  return {h, element, render:(c = context, options = {}) => h.renderComparisonAuthorFilter(container,c,{scopeRows:rows,rows,...options})};
}

test('Shared uses distinct recorded identities, not number of commits or display names', async () => {
  const data = [
    {...authors[0], name:'Same name', paths:['src/shared','src/shared','src/solo'], evidence:{'src/shared':[witness('a1'),witness('a2')]}},
    {...authors[1], name:'Same name'},
  ];
  const before = JSON.stringify(data);
  const calls = [];
  const cache = createComparisonAuthorCache(async (...args) => { calls.push(args); return data; });
  const model = cache.get(context); await cache.load(model); cache.setMode(model,'shared');
  assert.deepEqual(matching(model), ['src/shared']);
  assert.deepEqual(comparisonAuthorContributors(rows[0],model).map(a=>a.key), ['email:a@test','email:b@test']);
  assert.equal(comparisonAuthorContributors(rows[1],model).length,1);
  for (let i=0;i<20;i++) { cache.setMode(model,'all'); cache.setMode(model,'shared'); await cache.load(model); }
  assert.equal(calls.length,1,'mode switches reuse the existing history response');
  assert.equal(JSON.stringify(data),before,'metadata/evidence remain unchanged');
});

test('row aliases union contributors and deduplicate each identity once', () => {
  const renamed = {relative_path:'new',local:{relative_path:'old'},remote:{relative_path:'new'}};
  const model = {mode:'shared',authors:[{key:'a',paths:['old','new','new']},{key:'b',paths:['new']}]};
  assert.equal(comparisonAuthorMatches(renamed,model),true);
  assert.equal(comparisonAuthorContributors(renamed,model).length,2);
  model.authors = [{key:'a',paths:['old','new','new']}];
  assert.equal(comparisonAuthorMatches(renamed,model),false);
  model.authors.push({key:'b',paths:['new']});
  model.authors[0].paths = ['old'];
  assert.equal(comparisonAuthorMatches(renamed,model),true,'two aliases of a single comparison item count together');
});

test('changing mode clears surviving attribution; selecting Touched never silently restores it', async () => {
  const calls = [];
  const cache = createComparisonAuthorCache(async command => {
    calls.push(command); return command === 'comparison_authors' ? authors : {paths:['src/solo'], evidence:{}, ambiguous_paths:{}};
  });
  const model = cache.get(context); await cache.load(model);
  cache.select(model,authors[0].key); cache.setDirectOnly(model,true); await cache.loadStrict(model);
  assert.deepEqual(matching(model),['src/solo']);
  cache.setMode(model,'shared');
  assert.equal(comparisonAuthorStrict(model),false);
  assert.deepEqual(matching(model),['src/shared']);
  assert.equal(await cache.loadStrict(model),null);
  cache.select(model,'');
  assert.deepEqual(matching(model),rows.map(r=>r.relative_path));
  assert.equal(comparisonAuthorStrict(model),false);
  assert.equal(model.directOnly,false,'surviving analysis resets on filter changes');
  cache.select(model,authors[0].key);
  assert.equal(comparisonAuthorStrict(model),false);
  assert.deepEqual(matching(model),['src/shared','src/solo']);
  assert.equal(await cache.loadStrict(model),null);
  cache.setDirectOnly(model,true); await cache.loadStrict(model);
  assert.equal(comparisonAuthorStrict(model),true);
  assert.deepEqual(matching(model),['src/solo']);
  assert.deepEqual(calls,['comparison_authors','comparison_author_contributions']);
});

test('late strict completion cannot replace a Shared or All result', async () => {
  for (const mode of ['shared','all']) {
    let resolve;
    const cache = createComparisonAuthorCache(command => command === 'comparison_authors' ? Promise.resolve(authors) : new Promise(done=>{resolve=done;}));
    const model = cache.get(context); await cache.load(model);
    cache.select(model,authors[0].key); cache.setDirectOnly(model,true);
    const pending = cache.loadStrict(model); await Promise.resolve();
    cache.setMode(model,mode);
    const before = matching(model);
    resolve({paths:['src/solo'], ambiguous_paths:{}}); await pending;
    assert.equal(comparisonAuthorMode(model),mode);
    assert.deepEqual(matching(model),before);
    assert.equal(comparisonAuthorStrict(model),false);
  }
});

test('Shared missing history fails closed, distinguishes errors from no matches, and allows retry', async () => {
  let count = 0;
  const cache = createComparisonAuthorCache(async () => { if (++count === 1) throw new Error('incomplete local history'); return authors; });
  const model = cache.get(context); cache.setMode(model,'shared');
  assert.deepEqual(matching(model),[]);
  assert.match(comparisonAuthorEmptyMessage(model),/Loading contributor history/);
  await cache.load(model);
  assert.deepEqual(matching(model),[]);
  assert.match(comparisonAuthorEmptyMessage(model),/unavailable.*retry/);
  assert.doesNotMatch(comparisonAuthorEmptyMessage(model),/No compared items/);
  cache.setMode(model,'all'); assert.equal(matching(model).length,4);
  cache.setMode(model,'shared'); await cache.load(model);
  assert.deepEqual(matching(model),['src/shared']);
  assert.equal(count,2);
  assert.match(comparisonAuthorDiagnostic(model,4,1,false),/mode=shared phase=complete.*author_index=-1/);
  assert.doesNotMatch(comparisonAuthorDiagnostic(model,4,1,false),/Alice|a@test|Bob|b@test/);
});

test('Shared preference survives folder/revision changes but its contributor results do not leak', async () => {
  const pending = new Map();
  const cache = createComparisonAuthorCache((_, args) => new Promise(resolve=>pending.set(args.comparisonPaths[0],resolve)));
  const a = cache.get(scopedComparisonAuthorContext(context,[row('a/file')])); cache.setMode(a,'shared');
  const loadA = cache.load(a); await Promise.resolve();
  const b = cache.get(scopedComparisonAuthorContext({...context,rightRevision:'new-tip'},[row('b/file')]));
  assert.equal(b.mode,'shared'); assert.equal(comparisonAuthorMatches(row('b/file'),b),false);
  const loadB = cache.load(b); await Promise.resolve();
  pending.get('b/file')([{key:'one',paths:['b/file']}]); await loadB;
  pending.get('a/file')([{key:'one',paths:['a/file']},{key:'two',paths:['a/file']}]); await loadA;
  assert.equal(comparisonAuthorMatches(row('a/file'),a),true);
  assert.equal(comparisonAuthorMatches(row('a/file'),b),false);
  assert.equal(comparisonAuthorMatches(row('b/file'),b),false);
  assert.match(comparisonAuthorEmptyMessage(b),/No compared items match Shared files.*current filters/);
  assert.equal(cache.get(scopedComparisonAuthorContext(context,[row('a/file')])),a);
});

test('all/shared evidence is limited to row contributors and keeps exact witness paths/parents', async () => {
  const data = [...authors, {key:'outside',name:'Outside',paths:['elsewhere'],evidence:{elsewhere:[witness('outside')]}}];
  const cache = createComparisonAuthorCache(async()=>data);
  const model=cache.get(context); await cache.load(model);
  for (const mode of ['all','shared']) {
    cache.setMode(model,mode);
    const evidence = comparisonContributorEvidence(rows[0],model);
    assert.deepEqual(evidence.map(e=>[e.authorKey,e.commit,e.parent,e.path]),[
      ['email:a@test','alice','base','src/shared'],['email:b@test','bob','base','src/shared'],
    ]);
    assert.deepEqual(comparisonContributorEvidence(rows[3],model),[]);
  }
});

test('selector separates direct commits and commits plus merges, removes survival controls and clears a retained strict state', async () => {
  const calls=[];const cache=createComparisonAuthorCache(async command=>{calls.push(command);return authors;});
  const ui=renderer(cache), model=ui.render(); await cache.load(model);ui.render();
  assert.equal((ui.element.innerHTML.match(/<select /g)||[]).length,1);
  assert.match(ui.element.innerHTML,/>All differences<.*Files touched by multiple authors.*optgroup label="Author changes"/);
  assert.match(ui.element.innerHTML,/optgroup label="Author changes \+ merges"/);
  assert.doesNotMatch(ui.element.innerHTML,/data-author-direct|Surviving only|surviving contribution required/);
  const select=ui.element.querySelector('[data-author-select]'); select.value=authors[0].key; select.fire('change');
  assert.equal(model.mode,'direct'); assert.equal(ui.h.renders,1);
  model.strict.set(authors[0].key,{result:{paths:['src/solo'],no_contribution_paths:['src/shared']}});
  cache.select(model,authors[0].key,'touched');cache.setDirectOnly(model,true);assert.deepEqual(matching(model),['src/solo']);
  ui.element.querySelector('.comparison-author-help').open=true;ui.render();
  assert.equal(model.directOnly,false,'removing the checkbox must also clear its hidden effect');
  assert.deepEqual(matching(model),['src/shared','src/solo']);
  assert.match(ui.element.innerHTML,/<details class="comparison-author-help" open/);
  assert.match(ui.element.innerHTML,/2 items shown · non-merge author commits on the compared mainlines; merged side-branch history excluded/);
  const shared=ui.element.querySelector('[data-author-select]'); shared.value='@shared'; shared.fire('change'); ui.render();
  assert.equal(model.mode,'shared');assert.match(ui.element.innerHTML,/1 items shown · touched by 2\+ recorded authors/);
  assert.doesNotMatch(ui.element.innerHTML,/data-author-direct|Surviving only/);
  assert.deepEqual(calls,['comparison_authors'],'rendering and switching modes never request survival analysis');
});

test('one author in both categories has explicit selected labels but still counts as one contributor', async () => {
  const author={...authors[0],name:'<Alice>'};
  const calls=[];
  const cache=createComparisonAuthorCache(async command=>{calls.push(command);return [author];});
  const ui=renderer(cache),model=ui.render();await cache.load(model);await cache.loadIntroductions(model);
  for(const [mode,value,prefix] of [['direct',author.key,'Author changes:'],['introduced',`introduced:${author.key}`,'Author changes + merges:']]) {
    cache.select(model,author.key,mode);ui.render();
    assert.equal(ui.element.querySelector('[data-author-select]').value,value);
    assert.ok(ui.element.innerHTML.includes(`<option value="${value}">${prefix} &lt;Alice&gt; &lt;a@test&gt;</option>`));
    assert.equal((ui.element.innerHTML.match(/<select /g)||[]).length,1);
    assert.equal(comparisonAuthorContributors(rows[0],model).length,1);
  }
  cache.setMode(model,'shared');ui.render();
  assert.deepEqual(matching(model),[],'two menu categories must not create two contributors');
  assert.match(ui.element.innerHTML,/>Files touched by multiple authors</);
  assert.doesNotMatch(ui.element.innerHTML,/>Shared files · 2\+ authors</);
  assert.deepEqual(calls,['comparison_authors','comparison_introductions']);
});

test('retained selections with no matching author keep the category prefix', async () => {
  const cache=createComparisonAuthorCache(async()=>[]);
  const ui=renderer(cache),model=ui.render();await cache.load(model);await cache.loadIntroductions(model);
  for(const [mode,prefix] of [['direct','Author changes:'],['introduced','Author changes + merges:']]) {
    cache.select(model,'email:missing@test',mode);ui.render();
    assert.ok(ui.element.innerHTML.includes(`>${prefix} missing@test — no matching items here</option>`));
  }
});

test('Shared summaries count current text/state candidates but keep the full folder metadata context', async () => {
  const calls=[];
  const cache=createComparisonAuthorCache(async(command,args)=>{calls.push([command,args]);return authors;});
  const ui=renderer(cache), model=ui.render(); await cache.load(model); cache.setMode(model,'shared');
  ui.render(context,{rows:[rows[1]]});
  assert.match(ui.element.innerHTML,/0 items shown/);
  ui.render(context,{rows:[rows[0]]});
  assert.match(ui.element.innerHTML,/1 items shown/);
  assert.deepEqual(calls,[['comparison_authors',{...context,comparisonPaths:rows.map(r=>r.relative_path).sort()}]]);
  assert.match(ui.element.innerHTML,/Alice.*Bob/,'available identities do not jump while typing');
});

test('errors offer retry or All and never silently expose unfiltered rows', async () => {
  const cache=createComparisonAuthorCache(async()=>{throw new Error('Missing <history>');});
  const ui=renderer(cache), model=ui.render(); cache.setMode(model,'shared'); await cache.load(model); ui.render();
  assert.match(ui.element.innerHTML,/Missing &lt;history&gt;.*No filtered results were applied/);
  assert.match(ui.element.innerHTML,/data-load-authors/);
  assert.deepEqual(matching(model),[]);
  ui.element.querySelector('[data-clear-author]').fire('click'); ui.render();
  assert.equal(model.mode,'all'); assert.equal(matching(model).length,4);
  assert.match(ui.element.innerHTML,/Complete comparison remains visible/);
});

test('contributor details escape identities, show date/evidence and distinguish pointer authorship', async () => {
  const data=authors.map((a,i)=>({...a,name:i ? 'Bob' : '<Alice>',email:i ? 'b@test' : 'a&test'}));
  const cache=createComparisonAuthorCache(async()=>data);
  const ui=renderer(cache), model=ui.render(); await cache.load(model); cache.setMode(model,'shared');
  const html=ui.h.comparisonEvidenceBodyHtml(rows[0],model,comparisonContributorEvidence(rows[0],model));
  assert.match(html,/Contributors in this comparison: &lt;Alice&gt; &lt;a&amp;test&gt;, Bob &lt;b@test&gt;/);
  assert.match(html,/Full file comparison shown/);
  assert.match(html,/Recorded edits may have been overwritten later/);
  assert.match(html,/<time[^>]*>2026-10-25<\/time>/);
  assert.equal((html.match(/View change<\/button>/g)||[]).length,2);
  assert.doesNotMatch(html,/<Alice>/);
  const pointer={...rows[0],local:{...rows[0].local,kind:'submodule'}};
  const pointerHtml=ui.h.comparisonEvidenceBodyHtml(pointer,model,comparisonContributorEvidence(pointer,model));
  assert.match(pointerHtml,/Contributors to this submodule pointer/);
  assert.match(pointerHtml,/Internal file authors are not analyzed here/);
  assert.match(ui.h.comparisonEvidenceRowHtml(pointer,model),/Contributors · 2/);
});

test('All contributor disclosure and View change are lazy and preserve the main endpoint comparison', async () => {
  const cache=createComparisonAuthorCache(async()=>authors);
  const ui=renderer(cache), model=ui.render(); await cache.load(model);
  assert.match(ui.h.comparisonEvidenceRowHtml(rows[0],model),/Contributors · 2/);
  assert.equal(ui.h.comparisonEvidenceRowHtml(rows[3],model),'');
  const buttons=[0,1].map(index=>({dataset:{evidenceDiff:String(index)},addEventListener(_,fn){this.click=fn;}}));
  const body={innerHTML:'',querySelectorAll:()=>buttons};
  const details={open:false,dataset:{authorEvidence:'src/shared'},addEventListener(_,fn){this.toggle=fn;},querySelector:()=>body};
  const opened=[]; ui.h.openGitRevisionFileCompare=(r,args)=>opened.push([r,args]);
  ui.h.bindComparisonEvidence({querySelectorAll:()=>[details]},rows,model);
  assert.equal(body.innerHTML,''); details.toggle(); assert.equal(body.innerHTML,'');
  details.open=true; details.toggle(); assert.match(body.innerHTML,/Alice.*Bob/);
  buttons[1].click({preventDefault(){},stopPropagation(){}});
  assert.equal(opened.length,1); assert.equal(opened[0][0],rows[0]);
  assert.equal(opened[0][1].context,model.context);
  assert.equal(opened[0][1].touch.commit,'bob'); assert.equal(opened[0][1].touch.parent,'base');
  assert.equal(model.context.leftRevision,'start'); assert.equal(model.context.rightRevision,'end');
  assert.equal(model.mode,'all'); assert.equal(matching(model).length,4);
});

test('Shared ignores strict grouping/exclusions and renders only its matching endpoint rows', async () => {
  const cache=createComparisonAuthorCache(async()=>authors);
  const ui=renderer(cache), model=ui.render(); await cache.load(model);
  cache.select(model,authors[0].key); cache.setDirectOnly(model,true);
  model.strict.set(authors[0].key,{result:{paths:['src/solo'],structural_paths:{'src/solo':'src'},no_contribution_paths:['src/shared']}});
  cache.setMode(model,'shared');
  const html=ui.h.comparisonAuthorRowsHtml(rows.filter(r=>comparisonAuthorMatches(r,model)),rows,model,'data-row');
  assert.match(html,/src\/shared/); assert.doesNotMatch(html,/src\/solo|Reconfiguration|excluded/);
});

test('status dropdown behavior is retained and metadata remains opt-in without a retained filter', () => {
  const index=fs.readFileSync(path.join(__dirname,'../frontend/index.html'),'utf8');
  for (const id of ['gitCompareFlatFilter','subCompareFlatFilter']) {
    const select=index.match(new RegExp(`<select id="${id}">(.*?)</select>`))[1];
    assert.deepEqual([...select.matchAll(/value="([^"]+)"/g)].map(m=>m[1]),['all','all-files','modified','local-only','remote-only','type-changed','same']);
    assert.match(select,/All differences/);
  }
  const cache=createComparisonAuthorCache(()=>assert.fail('no automatic metadata walk'));
  const ui=renderer(cache), model=ui.render();
  assert.equal(model.mode,'all'); assert.match(ui.element.innerHTML,/Contributor filters…/);
  assert.equal(ui.h.comparisonEvidenceRowHtml(rows[0],model),'');
});

test('a retained author awaiting metadata is not presented as no contribution', () => {
  const cache=createComparisonAuthorCache(()=>assert.fail('helper does not load history'));
  const model=cache.get(context); cache.select(model,authors[0].key);
  assert.equal(comparisonAuthorEmptyMessage(model),'Loading contributor history…');
  assert.deepEqual(matching(model),[]);
});

const introduced = [{key:'email:integrator@test',name:'Integrator',email:'integrator@test',paths:['src/shared'],evidence:{'src/shared':[
  {commit:'merge',parent:'first-parent',date:'2026-10-25',kind:'merge',witness_path:'src/shared'},
]}}];

test('Introduced is opt-in, cached independently and does not redefine touched/shared/strict', async () => {
  const calls=[];
  const cache=createComparisonAuthorCache(async(command,args)=>{calls.push([command,args]);return command==='comparison_authors' ? authors : introduced;});
  const model=cache.get(context); await cache.load(model);
  assert.equal(calls.length,1);
  cache.select(model,introduced[0].key,'introduced');
  assert.deepEqual(matching(model),[]);
  assert.match(comparisonAuthorEmptyMessage(model),/Loading introduction history/);
  await cache.loadIntroductions(model);
  assert.deepEqual(matching(model),['src/shared']);
  assert.equal(comparisonAuthorStrict(model),false);
  assert.equal(await cache.loadStrict(model),null);
  assert.deepEqual(comparisonAuthorContributors(rows[0],model).map(a=>a.name),['Alice','Bob']);
  cache.select(model,introduced[0].key);
  assert.deepEqual(matching(model),[],'integrating others is not a non-merge touch');
  cache.setMode(model,'shared'); assert.deepEqual(matching(model),['src/shared']);
  cache.select(model,''); assert.equal(matching(model).length,4);
  cache.select(model,introduced[0].key,'introduced'); await cache.loadIntroductions(model);
  assert.deepEqual(calls.map(c=>c[0]),['comparison_authors','comparison_introductions']);
});

test('parent context is sent only to introduction analysis, never to personal/strict requests', async () => {
  const parentComparison={repositoryPath:'/parent',relativePath:'modules/unit',leftRevision:'p0',rightRevision:'p1'};
  const calls=[];
  const cache=createComparisonAuthorCache(async(command,args)=>{calls.push([command,args]);
    return command==='comparison_authors' ? authors : command==='comparison_introductions' ? introduced : {paths:['src/solo']};});
  const model=cache.get(scopedComparisonAuthorContext({...context,parentComparison},rows));
  await cache.load(model); cache.select(model,authors[0].key); cache.setDirectOnly(model,true); await cache.loadStrict(model);
  cache.setMode(model,'introduced'); await cache.loadIntroductions(model);
  assert.equal(Object.hasOwn(calls[0][1],'parentComparison'),false);
  assert.equal(Object.hasOwn(calls[1][1],'parentComparison'),false);
  assert.deepEqual(calls[2][1].parentComparison,parentComparison);
  assert.deepEqual(calls[2][1].comparisonPaths,rows.map(r=>r.relative_path).sort());
  assert.equal(Object.hasOwn(calls[2][1],'scopePaths'),false);
});

test('late introductions cannot overwrite another mode, revision or parent integration interval', async () => {
  const pending=[];
  const cache=createComparisonAuthorCache((command,args)=>command==='comparison_authors' ? Promise.resolve(authors)
    : new Promise(resolve=>pending.push({args,resolve})));
  const a=cache.get(context); await cache.load(a); cache.select(a,introduced[0].key,'introduced');
  const load=cache.loadIntroductions(a); await Promise.resolve();
  cache.setMode(a,'shared');
  const b=cache.get({...context,parentComparison:{repositoryPath:'/parent',relativePath:'unit',leftRevision:'p0',rightRevision:'p1'}});
  pending[0].resolve(introduced); await load;
  assert.equal(a.mode,'shared'); assert.deepEqual(matching(a),['src/shared']);
  assert.equal(b.introductions,null); assert.equal(b.authors,null);
  assert.notEqual(a,b);
  cache.select(a,''); assert.equal(matching(a).length,4);
});

test('introduction failures are incomplete, never empty ownership; explicit retry and All recover', async () => {
  let count=0;
  const cache=createComparisonAuthorCache(async command=>{if(command==='comparison_authors') return authors;
    if(++count===1) throw new Error('Missing intermediate <object>'); return introduced;});
  const ui=renderer(cache), model=ui.render(); await cache.load(model);
  cache.select(model,introduced[0].key,'introduced'); await cache.loadIntroductions(model);
  ui.render();
  assert.match(ui.element.innerHTML,/Missing intermediate &lt;object&gt;/);
  assert.match(comparisonAuthorEmptyMessage(model),/incomplete or unavailable/);
  assert.deepEqual(matching(model),[]);
  await cache.loadIntroductions(model); assert.equal(count,1,'no retry loop on rerender');
  ui.element.querySelector('[data-retry-introductions]').fire('click'); await model.introductionPending;
  ui.render(); assert.equal(count,2); assert.deepEqual(matching(model),['src/shared']);
  assert.match(ui.element.innerHTML,/1 items shown · integrated by this author/);
  cache.select(model,''); ui.render(); assert.equal(matching(model).length,4);
});

test('the same dropdown loads integration authors and only then offers their scoped selection', async () => {
  const cache=createComparisonAuthorCache(async command=>command==='comparison_authors' ? authors : introduced);
  const ui=renderer(cache), model=ui.render(); await cache.load(model); ui.render();
  assert.match(ui.element.innerHTML,/Load author changes \+ merges/);
  const select=ui.element.querySelector('[data-author-select]'); select.value='@introduced'; select.fire('change'); ui.render();
  assert.match(ui.element.innerHTML,/Reading author changes \+ merges/);
  await model.introductionPending; ui.render();
  assert.match(ui.element.innerHTML,/Choose an author under Author changes \+ merges/);
  assert.match(ui.element.innerHTML,/introduced:email:integrator@test/);
  const choose=ui.element.querySelector('[data-author-select]'); choose.value='introduced:email:integrator@test'; choose.fire('change'); ui.render();
  assert.equal(model.mode,'introduced'); assert.equal(model.selected,introduced[0].key);
  assert.equal((ui.element.innerHTML.match(/<select /g)||[]).length,1);
  assert.match(ui.element.innerHTML,/may include work by others/);
  assert.equal((ui.element.innerHTML.match(/data-author-direct checked/g)||[]).length,0);
});

test('integration evidence names original contributors and preserves the first-parent diff', async () => {
  const cache=createComparisonAuthorCache(async command=>command==='comparison_authors' ? authors : introduced);
  const ui=renderer(cache), model=ui.render(); await cache.load(model); cache.select(model,introduced[0].key,'introduced'); await cache.loadIntroductions(model);
  const evidence=helpers.comparisonAuthorEvidence(rows[0],model);
  assert.equal(evidence[0].path,'src/shared'); assert.equal(evidence[0].parent,'first-parent');
  const html=ui.h.comparisonEvidenceBodyHtml(rows[0],model,evidence);
  assert.match(html,/Author changes \+ merges<\/strong> · Integrator/);
  assert.match(html,/File contributors in this comparison: Alice.*Bob/);
  assert.match(html,/merge, compared with its first parent/);
  assert.match(html,/data-evidence-diff="0"/);
  assert.match(html,/Full comparison between the selected versions/);
  assert.doesNotMatch(html,/A contribution from this author remains/);
  assert.match(comparisonAuthorDiagnostic(model,4,1,false),/mode=introduced phase=complete/);
});

test('parent pointer evidence never opens its commit IDs in a child file diff', async () => {
  const data=[{...introduced[0],evidence:{'src/shared':[{commit:'parent-merge',parent:'parent-before',date:'2026-10-25',kind:'parent-merge-submodule',
    witness_path:'modules/<unit>',parent_repository:'/parent',before_revision:'child-a',after_revision:'child-b'}]}}];
  const cache=createComparisonAuthorCache(async command=>command==='comparison_authors' ? authors : data);
  const ui=renderer(cache), model=ui.render(); await cache.load(model); cache.select(model,introduced[0].key,'introduced'); await cache.loadIntroductions(model);
  const evidence=helpers.comparisonAuthorEvidence(rows[0],model);
  const html=ui.h.comparisonEvidenceBodyHtml(rows[0],model,evidence);
  assert.match(html,/parent merge brought in this item through a submodule revision change/);
  assert.match(html,/modules\/&lt;unit&gt;/); assert.match(html,/child-a.*child-b/);
  assert.match(html,/Parent repository: \/parent/);
  assert.doesNotMatch(html,/<unit>/);
  assert.match(html,/data-evidence-diff="0"/);
  const button={dataset:{evidenceDiff:'0'},addEventListener(_,fn){this.click=fn;}};
  const body={innerHTML:'',querySelectorAll:()=>[button]};
  const details={open:true,dataset:{authorEvidence:'src/shared'},addEventListener(_,fn){this.toggle=fn;},querySelector:()=>body};
  const opened=[];
  ui.h.openGitRevisionFileCompare=()=>assert.fail('parent commits must not be read in the child repository');
  ui.h.openSubmoduleComparisonDetails=(r,nested,args)=>opened.push({r,nested,args});
  ui.h.state.compareMode='submodule';
  ui.h.bindComparisonEvidence({querySelectorAll:()=>[details]},rows,model); details.toggle();
  button.click({preventDefault(){},stopPropagation(){}});
  assert.equal(opened[0].r.relative_path,'modules/<unit>');
  assert.equal(opened[0].args.touch.parent_repository,'/parent');
  assert.equal(opened[0].args.touch.parent,'parent-before');
  assert.equal(opened[0].args.touch.commit,'parent-merge');
  assert.equal(opened[0].nested,true);
});

test('changing child refs drops parent provenance, reversing swaps both pairs', () => {
  const source={repositoryPath:'/parent',relativePath:'unit',leftRevision:'p0',rightRevision:'p1',childLeft:'a',childRight:'b'};
  const direct=helpers.comparisonParentContext(source,'a','b');
  assert.deepEqual(direct,{repositoryPath:'/parent',relativePath:'unit',leftRevision:'p0',rightRevision:'p1'});
  assert.deepEqual(helpers.comparisonParentContext(source,'b','a'),{...direct,leftRevision:'p1',rightRevision:'p0'});
  assert.equal(helpers.comparisonParentContext(source,'a','new-ref'),null);
  assert.equal(helpers.comparisonParentContext(null,'a','b'),null);
  assert.equal(source.leftRevision,'p0');
});

test('merge-only scoped differences can load introduction authors even with no personal touches', async () => {
  const cache=createComparisonAuthorCache(async command=>command==='comparison_authors' ? [] : introduced);
  const ui=renderer(cache), model=ui.render(); await cache.load(model);
  cache.select(model,introduced[0].key,'introduced'); await cache.loadIntroductions(model); ui.render();
  assert.deepEqual(matching(model),['src/shared']);
  assert.match(ui.element.innerHTML,/1 items shown · integrated by this author/);
  assert.doesNotMatch(ui.element.innerHTML,/No author touches found/);
  const html=ui.h.comparisonEvidenceBodyHtml(rows[0],model,helpers.comparisonAuthorEvidence(rows[0],model));
  assert.doesNotMatch(html,/File contributors in this comparison/);
  assert.match(html,/merge, compared with its first parent/);
});

test('a pending strict result cannot narrow the newly chosen introduction filter', async () => {
  let finishStrict;
  const cache=createComparisonAuthorCache(command=>command==='comparison_authors' ? Promise.resolve(authors)
    : command==='comparison_introductions' ? Promise.resolve(introduced)
    : new Promise(resolve=>{finishStrict=resolve;}));
  const model=cache.get(context); await cache.load(model); cache.select(model,authors[0].key); cache.setDirectOnly(model,true);
  const strict=cache.loadStrict(model); await Promise.resolve();
  cache.select(model,introduced[0].key,'introduced'); await cache.loadIntroductions(model);
  finishStrict({paths:['src/solo']}); await strict;
  assert.deepEqual(matching(model),['src/shared']);
  assert.equal(comparisonAuthorStrict(model),false);
});

test('conversion imports stay in All with structural evidence, but do not qualify Touched or Shared', async () => {
  const conversion={...witness('conversion'),kind:'folder-submodule-conversion',witness_path:'src',side:'right',repository_path:'/repo',repository_id:'repo-id'};
  const edit={...witness('edit'),kind:'file-change',side:'right',repository_path:'/repo',repository_id:'repo-id'};
  const data=[{...authors[0],paths:['src/solo'],evidence:{'src/shared':[conversion],'src/solo':[conversion,edit],'src/unattributed':[conversion]}},
    {...authors[1],paths:['src/shared']}, {key:'converter',name:'Only structure',paths:[],evidence:{'src/other':[conversion]}}];
  const calls=[];
  const cache=createComparisonAuthorCache(async (...args)=>{calls.push(args);return data;});
  const ui=renderer(cache), model=ui.render(); await cache.load(model); ui.render();
  assert.deepEqual(matching(model),rows.map(r=>r.relative_path));
  assert.deepEqual(comparisonAuthorContributors(rows[0],model).map(a=>a.name),['Bob']);
  assert.equal(comparisonAuthorContributors(rows[3],model).length,0);
  assert.match(ui.h.comparisonEvidenceRowHtml(rows[3],model),/History · reconfiguration/);
  assert.doesNotMatch(ui.element.innerHTML,/<option value="converter">/);
  const structure=helpers.comparisonStructuralEvidence(rows[3],model);
  const html=ui.h.comparisonEvidenceBodyHtml(rows[3],model,structure);
  assert.match(html,/This item differs between the selected versions/);
  assert.match(html,/Reconfiguration · individual file edits not established/);
  assert.match(html,/Right history.*Repository: \/repo/);
  assert.doesNotMatch(html,/Integrated by|A contribution from this author remains/);
  cache.select(model,authors[0].key);
  assert.deepEqual(matching(model),['src/solo']);
  assert.deepEqual(helpers.comparisonAuthorEvidence(rows[1],model).map(e=>e.commit),['edit']);
  cache.setMode(model,'shared'); assert.deepEqual(matching(model),[]);
  cache.setMode(model,'all'); assert.equal(matching(model).length,4);
  assert.equal(calls.length,1,'classification and disclosure reuse the loaded response');
});

test('Touched, Introduced, Shared and All explanations follow the current selection, never a late result', async () => {
  let complete;
  const cache=createComparisonAuthorCache(command=>command==='comparison_authors' ? Promise.resolve(authors)
    : new Promise(resolve=>{complete=resolve;}));
  const ui=renderer(cache), model=ui.render(); await cache.load(model);
  cache.select(model,introduced[0].key,'introduced'); const pending=cache.loadIntroductions(model); await Promise.resolve();
  cache.setMode(model,'all'); complete(introduced); await pending;
  let html=ui.h.comparisonEvidenceBodyHtml(rows[0],model,comparisonContributorEvidence(rows[0],model));
  assert.match(html,/This item differs between the selected versions/); assert.doesNotMatch(html,/Integrated by/);
  cache.select(model,introduced[0].key,'introduced');
  html=ui.h.comparisonEvidenceBodyHtml(rows[0],model,helpers.comparisonAuthorEvidence(rows[0],model));
  assert.match(html,/Author changes \+ merges<\/strong> · Integrator/);
  cache.select(model,authors[0].key);
  html=ui.h.comparisonEvidenceBodyHtml(rows[0],model,helpers.comparisonAuthorEvidence(rows[0],model));
  assert.match(html,/Changed in this author’s non-merge commit/); assert.doesNotMatch(html,/Integrated by/);
  cache.setMode(model,'shared');
  html=ui.h.comparisonEvidenceBodyHtml(rows[0],model,comparisonContributorEvidence(rows[0],model));
  assert.match(html,/At least two recorded authors/); assert.doesNotMatch(html,/Integrated by/);
});

test('diagnostics carry exact mode, witness and anonymous repository context without contents or identities', () => {
  const model={context,mode:'touched',selected:'email:alice@test',directOnly:true};
  const touch={...witness('commit'),path:'module/old\nname',kind:'file-change',side:'left',repository_id:'anonymous-id',repository_path:'/private-repo',authorName:'Alice',authorEmail:'alice@test'};
  const message=helpers.comparisonEvidenceDiagnostic(row('module/new'),model,touch);
  const data=JSON.parse(message.slice(message.indexOf(': ')+2));
  assert.equal(data.mode,'touched'); assert.equal(data.surviving,true);
  assert.equal(data.side,'left'); assert.equal(data.kind,'file-change'); assert.equal(data.repository_id,'anonymous-id');
  assert.equal(data.item,'module/new'); assert.equal(data.witness_path,'module/old\nname');
  assert.equal(data.commit,'commit'); assert.equal(data.parent,'base');
  assert.doesNotMatch(message,/Alice|alice@test|\/private-repo|\n/);
});

test('surviving attribution persists through rerenders only, not another author, scope or return navigation', async () => {
  const cache=createComparisonAuthorCache(async()=>authors);
  const a=cache.get(context); await cache.load(a); cache.select(a,authors[0].key); cache.setDirectOnly(a,true);
  assert.equal(comparisonAuthorStrict(cache.get(context)),true,'ordinary rerender preserves explicit choice');
  const b=cache.get({...context,rightRevision:'another'}); await cache.load(b);
  assert.equal(comparisonAuthorStrict(b),false);
  assert.equal(comparisonAuthorStrict(cache.get(context)),false,'returning to cached results cannot resurrect strict filtering');
  cache.setDirectOnly(a,true); cache.select(a,authors[1].key);
  assert.equal(comparisonAuthorStrict(a),false);
  assert.deepEqual(matching(a),['src/shared','src/other']);
});

test('evidence names the recorded add/edit/delete action independently of the endpoint row status', async () => {
  const cache=createComparisonAuthorCache(async()=>authors),ui=renderer(cache),model=ui.render();await cache.load(model);
  cache.select(model,authors[0].key);
  for(const action of ['Added','Modified','Deleted']) {
    const event={...witness('event'),change:action,kind:'file-change',side:'left',repository_path:'/repo'};
    const html=ui.h.comparisonEvidenceBodyHtml({...rows[0],status:'modified'},model,[event]);
    assert.match(html,new RegExp(`File ${action.toLowerCase()}`));
    assert.match(html,/Left history/);
    assert.match(html,/View change/);
  }
  const html=ui.h.comparisonEvidenceContextHtml({...witness('merge'),kind:'merge',change:'Added'},model);
  assert.match(html,/File added through merge/);
  cache.setDirectOnly(model,true);
  assert.match(ui.h.comparisonEvidenceBodyHtml(rows[0],model,[witness('own')]),/At least one change by the selected author survives/);
});

test('split-conversion evidence stays unproven in All and Integrated, never a file contributor', async () => {
  const event={...witness('restore'),kind:'unproven-structural-change',witness_path:'src',change:'Added',side:'right'};
  const structural={key:'alice',name:'Alice',paths:[],evidence:{'src/shared':[event]}};
  const cache=createComparisonAuthorCache(async command=>command==='comparison_introductions'?[{...structural,paths:['src/shared']}]:[structural]);
  const ui=renderer(cache),model=ui.render();await cache.load(model);
  assert.equal(comparisonAuthorContributors(rows[0],model).length,0);
  const evidence=helpers.comparisonStructuralEvidence(rows[0],model);
  assert.equal(evidence.length,1);
  assert.match(ui.h.comparisonEvidenceBodyHtml(rows[0],model,evidence),/Folder change recorded|individual file edits not established/);
  cache.select(model,'alice');assert.deepEqual(matching(model),[]);
  cache.select(model,'alice','introduced');await cache.loadIntroductions(model);
  assert.deepEqual(matching(model),['src/shared']);
  assert.match(ui.h.comparisonEvidenceBodyHtml(rows[0],model,helpers.comparisonAuthorEvidence(rows[0],model)),/submodule change was recorded in a separate commit/);
});

test('committed and workspace views never load survival analysis even with retained legacy state', async () => {
  const calls=[];const cache=createComparisonAuthorCache(async command=>{calls.push(command);return authors;});
  const ui=renderer(cache),model=ui.render();await cache.load(model);cache.select(model,authors[0].key);
  for(const workspace of [false,true]) {
    cache.setDirectOnly(model,true);ui.render(context,{workspace});
    assert.equal(model.directOnly,false);
    assert.deepEqual(matching(model),['src/shared','src/solo']);
    assert.doesNotMatch(ui.element.innerHTML,/type="checkbox"|Surviving only|Checking surviving/);
  }
  await Promise.resolve();assert.deepEqual(calls,['comparison_authors']);
});


test('split conversion evidence opens its structural root and witness pair, never a folder as a text blob', async () => {
  const touch={...witness('imported'),kind:'unproven-structural-change',witness_path:'src',repository_path:'/repo',change:'Added',side:'right'};
  const data=[{key:'alice',name:'Alice',paths:[],evidence:{'src/shared':[touch]}}];
  const cache=createComparisonAuthorCache(async()=>data);
  const ui=renderer(cache), model=ui.render(); await cache.load(model);
  const button={dataset:{evidenceDiff:'0'},addEventListener(_,fn){this.click=fn;}};
  const body={innerHTML:'',querySelectorAll:()=>[button]};
  const details={open:true,dataset:{authorEvidence:'src/shared'},addEventListener(_,fn){this.toggle=fn;},querySelector:()=>body};
  const opened=[];
  ui.h.openGitRevisionFileCompare=()=>assert.fail('a structural root is not a file blob');
  ui.h.openSubmoduleComparisonDetails=(r,nested,evidence)=>opened.push({r,nested,evidence});
  ui.h.bindComparisonEvidence({querySelectorAll:()=>[details]},rows,model); details.toggle();
  button.click({preventDefault(){},stopPropagation(){}});
  assert.equal(opened.length,1);
  assert.equal(opened[0].r.relative_path,'src');
  assert.equal(opened[0].evidence.touch.parent,'base');
  assert.equal(opened[0].evidence.touch.commit,'imported');
  assert.equal(opened[0].evidence.touch.repository_path,'/repo');
  assert.equal(model.context.leftRevision,'start');
  assert.equal(model.context.rightRevision,'end');
});


test('evidence distinguishes a qualifying side-branch commit from the merge itself, without changing the diff', () => {
  const cache=createComparisonAuthorCache(async()=>authors),ui=renderer(cache);
  const model={context,mode:'touched',authors,selected:authors[0].key};
  const event={...witness('original-commit'),kind:'file-change',direct:false,side:'right'};
  const html=ui.h.comparisonEvidenceBodyHtml(rows[0],model,[event]);
  assert.match(html,/From merged history/);
  assert.match(html,/Right history/);
  assert.match(html,/File modified/);
  assert.doesNotMatch(html,/Modified through merge/);
  for(const direct of [true,undefined]) {
    assert.doesNotMatch(ui.h.comparisonEvidenceContextHtml({...event,direct},model),/From merged history/);
  }
  const log=JSON.parse(helpers.comparisonEvidenceDiagnostic(rows[0],model,event).split(': ').slice(1).join(': '));
  assert.equal(log.first_parent,false);assert.equal(log.commit,'original-commit');
  assert.equal(helpers.comparisonAuthorEvidence(rows[0],{...model,authors:[{...authors[0],evidence:{'src/shared':[event]}}]})[0].commit,'original-commit');
});

test('both modes exclude standalone side-history commits; broader mode adds own merge imports', async () => {
  const own = {...authors[0],paths:['src/solo','src/shared'],direct_paths:['src/solo'],evidence:{
    'src/solo':[{...witness('mainline'),kind:'file-change',side:'left'}],
    'src/shared':[{...witness('side-branch'),direct:false,kind:'file-change',side:'right'}],
  }};
  const foreign={...authors[1],direct_paths:[],paths:['src/other']};
  const broad={...own,paths:['src/solo','src/shared','src/other'],evidence:{...own.evidence,'src/other':[{...witness('merge'),kind:'merge'}]}};
  const calls=[];const cache=createComparisonAuthorCache(async(command,args)=>{calls.push([command,args]);return command==='comparison_authors' ? [own,foreign] : [broad];});
  const ui=renderer(cache),model=ui.render();await cache.load(model);ui.render();
  const select=ui.element.querySelector('[data-author-select]');select.value=own.key;select.fire('change');ui.render();
  assert.equal(model.mode,'direct');assert.deepEqual(matching(model),['src/solo']);
  assert.deepEqual(helpers.comparisonAuthorEvidence(rows[0],model),[],'a merged-side witness cannot justify a direct result');
  assert.equal(helpers.comparisonAuthorEvidence(rows[1],model)[0].commit,'mainline');
  assert.match(ui.element.innerHTML,/Author changes: Alice/);
  assert.doesNotMatch(ui.element.innerHTML,/Author changes: Bob/,'an author with only merged-side changes is absent from the direct category');
  const original=rows[1];assert.equal(rows.filter(r=>comparisonAuthorMatches(r,model))[0],original,'opening uses the unchanged endpoint row');
  await cache.loadIntroductions(model);
  const choose=ui.element.querySelector('[data-author-select]');choose.value=`introduced:${own.key}`;choose.fire('change');ui.render();
  assert.equal(model.mode,'introduced');assert.deepEqual(matching(model),['src/solo','src/other']);
  assert.match(ui.element.innerHTML,/Author changes \+ merges: Alice/);
  assert.match(comparisonAuthorDiagnostic(model,4,3,false),/history_author_index=0 history_paths=2 direct_paths=1 integrated_paths=2 integration_missing_history_paths=0/);
  assert.equal(calls.length,2);assert.deepEqual(calls[0][1],calls[1][1],'both requests have exactly the same revisions and path scope');
  for(let i=0;i<20;i++){cache.select(model,own.key,'direct');ui.render();cache.select(model,own.key,'introduced');ui.render();}
  assert.equal(calls.length,2,'switching cached modes adds no history reads or survival scans');
});

test('direct filtering keeps ancestor containers and uses the same leaf set in List and Drill-down', async () => {
  const {comparisonViewRows}=helpers;
  const leaf=[row('a/own'),row('b/merged'),row('a/other')];
  const directories=['a','b'].map(path=>({relative_path:path,local:{relative_path:path,kind:'folder'},remote:{relative_path:path,kind:'folder'}}));
  const author={key:'a',name:'A',paths:['a/own','b/merged'],direct_paths:['a/own'],evidence:{'a/own':[witness('own')]}};
  const cache=createComparisonAuthorCache(async()=>[author]);const model=cache.get(context);await cache.load(model);cache.select(model,'a','direct');
  assert.deepEqual(comparisonViewRows(directories,leaf,model).rows,[directories[0]]);
  assert.deepEqual(comparisonViewRows(directories,leaf,model,{flat:true}).rows,[leaf[0]]);
  assert.deepEqual(comparisonViewRows(directories,leaf,model,{flat:true,folderTerms:['b']}).rows,[]);
});

test('direct mode never guesses first-parent membership when metadata is absent', async () => {
  const cache=createComparisonAuthorCache(async()=>[{key:'a',name:'A',paths:['src/solo'],evidence:{'src/solo':[witness('old')]}}]);
  const model=cache.get(context);await cache.load(model);cache.select(model,'a','direct');
  assert.deepEqual(matching(model),[]);
  assert.match(comparisonAuthorEmptyMessage(model),/history is unavailable.*Reload/);
});

test('cross-mode diagnostic detects missing integration coverage without concealing it or logging identities', async () => {
  const cache=createComparisonAuthorCache(async command=>command==='comparison_authors' ? authors : [{...authors[0],paths:['src/solo']}]);
  const model=cache.get(context);await cache.load(model);cache.select(model,authors[0].key,'direct');
  assert.match(comparisonAuthorDiagnostic(model,4,2,false),/integrated_paths=-1 integration_missing_history_paths=-1/);
  await cache.loadIntroductions(model);cache.select(model,authors[0].key,'introduced');
  const log=comparisonAuthorDiagnostic(model,4,1,false);
  assert.match(log,/history_paths=2 direct_paths=2 integrated_paths=1 integration_missing_history_paths=1/);
  assert.doesNotMatch(log,/Alice|a@test|src\/shared/);
  assert.deepEqual(matching(model),['src/solo'],'diagnostics never silently union results to mask a mismatch');
});

test('mainline author changes are independent of endpoint order and exclude merged side history', async () => {
  const own=row('folder/own'), other=row('folder/reference'), shared=row('folder/both'), merged=row('folder/imported');
  const leaves=[own,other,shared,merged];
  const data={key:'a',name:'A',paths:leaves.map(r=>r.relative_path),direct_paths:leaves.slice(0,3).map(r=>r.relative_path),evidence:{
    'folder/own':[{...witness('left-own'),side:'left'}],
    'folder/reference':[{...witness('right-own'),side:'right'}],
    'folder/both':[{...witness('left-both'),side:'left'},{...witness('right-both'),side:'right'}],
    'folder/imported':[{...witness('old-side-branch'),side:'left',direct:false}],
  }};
  const calls=[];
  const cache=createComparisonAuthorCache(async(command,args)=>{
    calls.push([command,args]);
    return [{...data,evidence:Object.fromEntries(Object.entries(data.evidence).map(([path,events])=>[path,events.map(event=>({...event,side:args.leftRevision==='end' ? event.side==='left' ? 'right' : 'left' : event.side}))]))}];
  });
  const forward=cache.get(scopedComparisonAuthorContext(context,leaves));await cache.load(forward);cache.select(forward,'a','direct');
  assert.deepEqual(leaves.filter(r=>comparisonAuthorMatches(r,forward)),[own,other,shared]);
  assert.deepEqual(helpers.comparisonAuthorEvidence(other,forward).map(e=>e.commit),['right-own']);
  assert.deepEqual(helpers.comparisonAuthorEvidence(shared,forward).map(e=>e.commit),['left-both','right-both']);
  const reverse=cache.get(scopedComparisonAuthorContext({...context,leftRevision:'end',rightRevision:'start'},leaves));await cache.load(reverse);
  assert.equal(reverse.mode,'direct');assert.deepEqual(leaves.filter(r=>comparisonAuthorMatches(r,reverse)),[own,other,shared]);
  assert.deepEqual(helpers.comparisonAuthorEvidence(other,reverse).map(e=>e.commit),['right-own']);
  assert.deepEqual(helpers.comparisonAuthorEvidence(shared,reverse).map(e=>e.commit),['left-both','right-both']);
  assert.deepEqual(leaves.filter(r=>comparisonAuthorMatches(r,forward)),[own,other,shared],'reversed results cannot overwrite the original model');
  assert.equal(calls.length,2);
  assert.match(comparisonAuthorDiagnostic(reverse,4,2,false),/direct_side=both branch_paths=3/);
});

test('a mainline file edit and conversion both qualify with distinct operation evidence', async () => {
  const item=row('unit/file');const data={key:'a',name:'A',paths:['unit/file'],direct_paths:['unit/file'],evidence:{'unit/file':[
    {...witness('conversion'),side:'left',kind:'unproven-structural-change',witness_path:'unit'},
    {...witness('reference-edit'),side:'right',kind:'file-change'},
  ]}};
  const cache=createComparisonAuthorCache(async()=>[data]);const model=cache.get(context);await cache.load(model);cache.select(model,'a','direct');
  assert.equal(comparisonAuthorMatches(item,model),true);
  assert.deepEqual(helpers.comparisonAuthorEvidence(item,model).map(t=>t.commit),['conversion','reference-edit']);
  assert.match(comparisonAuthorEmptyMessage(model),/No matching non-merge author changes on the compared mainlines/);
});

test('merge-source reads are lazy, deduplicated and pinned to the witness repository/path', async () => {
  const calls=[]; let finish;
  const invoke=(cmd,args)=>{calls.push([cmd,args]);return new Promise(resolve=>{finish=resolve;});};
  const cache=createComparisonAuthorCache(async()=>authors);const model=cache.get(context);
  await cache.load(model);cache.select(model,authors[0].key,'direct');
  assert.equal(calls.length,0);
  const touch={kind:'parent-merge-submodule',commit:'parent-merge',witness_path:'modules/unit',parent_repository:'/parent',repository_path:'/child'};
  const first=helpers.loadComparisonMergeSource(model,touch,invoke);
  const second=helpers.loadComparisonMergeSource(model,touch,invoke);await Promise.resolve();
  assert.deepEqual(calls,[['comparison_merge_source',{repositoryPath:'/parent',revision:'parent-merge',relativePath:'modules/unit'}]]);
  const result={merge:{revision:'parent-merge'},sources:[]};finish(result);
  assert.equal(await first,result);assert.equal(await second,result);
  assert.equal(await helpers.loadComparisonMergeSource(model,touch,invoke),result);assert.equal(calls.length,1);
  assert.equal(await helpers.loadComparisonMergeSource(model,{kind:'commit'},invoke),null);
  assert.equal(helpers.comparisonIsMergeWitness({kind:'unproven-structural-change',is_merge:true}),true);
});

test('failed merge-source reads can retry without clearing the comparison filter or leaking into another context', async () => {
  const cache=createComparisonAuthorCache(async()=>authors);const model=cache.get(context);await cache.load(model);cache.select(model,authors[0].key,'direct');
  const before=matching(model);let calls=0;
  const touch={kind:'merge',commit:'m',repository_path:'/repo',path:'src/shared'};
  const invoke=async()=>{if(++calls===1) throw new Error('missing local objects');return {sources:[]};};
  await assert.rejects(helpers.loadComparisonMergeSource(model,touch,invoke),/missing local objects/);
  await helpers.loadComparisonMergeSource(model,touch,invoke);assert.equal(calls,2);assert.deepEqual(matching(model),before);
  const other=cache.get({...context,rightRevision:'other'});assert.equal(other.mergeSources,undefined);
  await assert.rejects(helpers.loadComparisonMergeSource(model,{kind:'merge',commit:'m',path:'f'},invoke),/repository or path/);
});

test('merge source UI distinguishes integration, actual path history, combined results and incomplete attribution', () => {
  const ui=renderer(createComparisonAuthorCache(async()=>[]));
  const data={merge:{name:'<Integrator>',email:'integrator@test',revision:'merge-id'},first_parent:'before-id',changes_current:true,omitted_parents:0,sources:[
    {revision:'incoming-id',subject:'<unrelated tip>',present:true,matches_result:true,history:{status:'recorded-change',change:{name:'Writer',email:'writer@test',revision:'source-change',date:'2026-11-28',is_merge:false}}},
    {revision:'second-parent',subject:'Other',present:true,matches_result:false,history:{status:'ambiguous',change:null}},
  ]};
  const html=ui.h.comparisonMergeSourceHtml(data);
  assert.match(html,/Merge recorded by &lt;Integrator&gt;/);assert.match(html,/before merge.*before-i.*merge result.*merge-id/);
  assert.match(html,/Incoming parent.*incoming.*&lt;unrelated tip&gt;/);assert.match(html,/Last recorded path change on this source: Writer/);
  assert.match(html,/result matches this source version/);assert.match(html,/result differs from this source/);
  assert.match(html,/unique origin was not established/);assert.doesNotMatch(html,/<Integrator>|<unrelated tip>/);
  for(const status of ['limit','unavailable']) {
    data.sources[0].history={status,change:null};assert.match(ui.h.comparisonMergeSourceHtml(data),/origin remains incomplete/);
  }
});

test('late merge-source completion cannot update detached evidence after navigation', async () => {
  const ui=renderer(createComparisonAuthorCache(async()=>[]));const model={context};let finish;
  ui.h.invoke=()=>new Promise(resolve=>{finish=resolve;});
  const target={dataset:{mergeSource:'0'},isConnected:true,innerHTML:'waiting'};
  ui.h.bindComparisonMergeSources({querySelectorAll:()=>[target]},model,[{kind:'merge',commit:'m',repository_path:'/repo',path:'f'}]);
  await Promise.resolve();target.isConnected=false;finish({merge:{name:'Alice',revision:'m'},sources:[]});
  await new Promise(resolve=>setImmediate(resolve));assert.equal(target.innerHTML,'waiting');
});


test('broad evidence labels an own side-history commit separately from a mainline edit and a merge', () => {
  const cache = createComparisonAuthorCache(async () => authors);
  const {h} = renderer(cache);
  const base = {commit:'own',parent:'base',kind:'commit',change:'Modified',side:'right',direct:false,is_merge:false};
  const side = h.comparisonEvidenceContextHtml(base, {context});
  assert.match(side, /From merged history/);
  assert.doesNotMatch(h.comparisonEvidenceContextHtml({...base,direct:true},{context}), /From merged history/);
  assert.doesNotMatch(h.comparisonEvidenceContextHtml({...base,kind:'merge',is_merge:true},{context}), /qualifying non-merge/);
});

test('Merges only reuses the broad history, keeps only selected author merge witnesses, and counts paths once', async () => {
  const calls=[];
  const introductions=[{key:'email:a@test',name:'Alice',paths:['src/shared','src/solo','src/other'],evidence:{
    'src/shared':[{...witness('own'),kind:'commit'},{...witness('m1'),kind:'merge',is_merge:true},{...witness('m2'),kind:'merge',is_merge:true}],
    'src/solo':[{...witness('pointer'),kind:'submodule-update',is_merge:false}],
    'src/other':[{...witness('parent-m'),kind:'parent-merge-submodule',is_merge:true}],
  }},{key:'email:b@test',name:'Bob',paths:['src/unattributed'],evidence:{'src/unattributed':[{...witness('bob-merge'),kind:'merge',is_merge:true}]}}];
  const cache=createComparisonAuthorCache(async command=>{calls.push(command);return command==='comparison_authors'?authors:introductions;});
  const model=cache.get(context);await cache.load(model);await cache.loadIntroductions(model);
  cache.select(model,'email:a@test','merged');
  assert.deepEqual(matching(model),['src/shared','src/other']);
  assert.deepEqual(helpers.comparisonAuthorEvidence(rows[0],model).map(e=>e.commit),['m1','m2']);
  assert.equal(comparisonAuthorStrict(model),false);
  for(let i=0;i<10;i++){cache.setMode(model,'introduced');cache.setMode(model,'merged');await cache.loadIntroductions(model);}
  assert.deepEqual(calls,['comparison_authors','comparison_introductions']);
  assert.match(comparisonAuthorDiagnostic(model,4,2,false),/mode=merged phase=complete/);
  cache.select(model,'email:b@test','merged');assert.deepEqual(matching(model),['src/unattributed']);
  cache.select(model,'email:a@test','direct');assert.deepEqual(matching(model),['src/shared','src/solo']);
});

test('Merges only is a choice in the existing dropdown, fails closed on incomplete history and retries', async () => {
  let fail=true;const data=[{key:'email:a@test',name:'Alice',paths:['src/shared'],evidence:{'src/shared':[{...witness('m'),kind:'merge',is_merge:true}]}}];
  const cache=createComparisonAuthorCache(async command=>{if(command==='comparison_authors')return authors;if(fail)throw Error('shallow');return data;});
  const ui=renderer(cache);const model=ui.render();await cache.load(model);ui.render();
  assert.equal((ui.element.innerHTML.match(/<select/g)||[]).length,1);
  assert.match(ui.element.innerHTML,/optgroup label="Merges only"/);
  ui.element.querySelector('[data-author-select]').fire('change',{value:'merged:email:a@test'});
  assert.equal(model.mode,'merged');assert.deepEqual(matching(model),[]);
  await cache.loadIntroductions(model);assert.match(comparisonAuthorEmptyMessage(model),/incomplete.*retry/);
  ui.render();assert.match(ui.element.innerHTML,/shallow/);
  fail=false;await cache.loadIntroductions(model,true);ui.render();
  assert.deepEqual(matching(model),['src/shared']);assert.match(ui.element.innerHTML,/1 items · merges only/);
  assert.equal(ui.element.querySelector('[data-author-select]').value,'merged:email:a@test');
  const html=ui.h.comparisonEvidenceBodyHtml(rows[0],model,helpers.comparisonAuthorEvidence(rows[0],model));
  assert.match(html,/Merges only<\/strong> · Alice/);assert.match(html,/not ownership of every line/);assert.match(html,/Full comparison between the selected versions/);
});

test('merge source detail separates multiple original contributors, nested mergers, dates and incomplete evidence', () => {
  const ui=renderer(createComparisonAuthorCache(async()=>authors));
  const event=(revision,email,is_merge=false)=>({revision,name:'<Same name>',email,date:'2026-11-30',author_date:'2000-01-01',committer_name:'Build bot',committer_email:'bot@test',parents:['p0'],is_merge});
  const a=event('original-a','a@test'),b=event('original-b','b@test'),inner=event('nested','merger@test',true);
  const data={merge:event('merge','target@test',true),first_parent:'before',changes_current:true,sources:[],omitted_parents:0,incoming_history:{
    status:'complete',contributors:[{name:a.name,email:a.email,changes:4,examples:[a],omitted_examples:3},{name:b.name,email:b.email,changes:1,examples:[b],omitted_examples:0}],
    merges:[inner],omitted_merges:0,structural_changes:[],omitted_structural_changes:0,
  }};
  let html=ui.h.comparisonMergeSourceHtml(data);
  assert.match(html,/Incoming file history.*2 recorded authors/);assert.match(html,/a@test/);assert.match(html,/b@test/);
  assert.match(html,/Intermediate merges · 1/);assert.match(html,/merger@test/);assert.match(html,/data-source-change="original-a"/);
  assert.match(html,/Author date: 2000-01-01 · Commit date: 2026-11-30 · Committer: Build bot bot@test/);
  assert.match(html,/additional commits counted/);assert.doesNotMatch(html,/<Same name>/);
  assert.match(html,/does not prove that each edit survives/);
  data.incoming_history.status='limit';html=ui.h.comparisonMergeSourceHtml(data);
  assert.match(html,/incomplete/);assert.match(html,/Listed evidence is partial/);
  data.scope='submodule-pointer';html=ui.h.comparisonMergeSourceHtml(data);
  assert.match(html,/Incoming pointer history/);assert.match(html,/Internal file authors require a submodule comparison/);
});

test('source View change uses the original commit and real parent, preserving comparison and repository context', async () => {
  const ui=renderer(createComparisonAuthorCache(async()=>authors));const opened=[];
  ui.h.openGitRevisionFileCompare=(...args)=>opened.push(args);
  ui.h.openSubmoduleComparisonDetails=(...args)=>opened.push(args);
  for(const pointer of [false,true]){
    const button={dataset:{sourceChange:'original'},addEventListener(_,fn){this.click=fn;}};
    const target={dataset:{mergeSource:'0'},isConnected:true,querySelectorAll:()=>[button]};
    ui.h.invoke=async()=>({merge:{revision:'merge',name:'Integrator',parents:['before']},first_parent:'before',changes_current:true,sources:[],incoming_history:{status:'complete',contributors:[{name:'Writer',changes:1,examples:[{revision:'original',name:'Writer',parents:['original-parent']}]}],merges:[],structural_changes:[]}});
    const touch={commit:'merge',kind:pointer?'parent-merge-submodule':'merge',repository_path:'/repo',parent_repository:pointer?'/parent':null,witness_path:pointer?'modules/unit':'src/shared',side:'right'};
    const model={context,mode:'merged',selected:'writer'};
    const before=JSON.stringify(model.context);
    ui.h.bindComparisonMergeSources({querySelectorAll:()=>[target]},model,[touch],rows[0]);
    await new Promise(resolve=>setImmediate(resolve));
    button.click({preventDefault(){},stopPropagation(){}});
    const args=opened.at(-1);const evidence=pointer?args[2]:args[1];
    assert.equal(evidence.touch.commit,'original');assert.equal(evidence.touch.parent,'original-parent');
    assert.equal(evidence.touch.parent_repository,pointer?'/parent':null);assert.equal(evidence.touch.path,touch.witness_path);
    assert.equal(JSON.stringify(model.context),before);
  }
});

test('incomplete source results are retryable when local history arrives at the same merge SHA', async()=>{
  let count=0;const partial={incoming_history:{status:'unavailable'},sources:[]};
  const complete={incoming_history:{status:'complete'},sources:[]};
  const invoke=async()=>++count===1?partial:complete;
  const model={};const touch={kind:'merge',commit:'same-sha',repository_path:'/repo',path:'file'};
  const pending=helpers.loadComparisonMergeSource(model,touch,invoke);
  const duplicate=helpers.loadComparisonMergeSource(model,touch,invoke);
  assert.equal(await pending,partial);assert.equal(await duplicate,partial);assert.equal(count,1);
  assert.equal(await helpers.loadComparisonMergeSource(model,touch,invoke),complete);assert.equal(count,2);
  assert.equal(await helpers.loadComparisonMergeSource(model,touch,invoke),complete);assert.equal(count,2);
});


test('conversion descendants qualify as author changes without claiming content authorship; all modes preserve endpoint rows',async()=>{
  const root='errm_common', file=root+'/i/config.grl';
  const conversion={...witness('converted'),kind:'folder-submodule-conversion',change:'Added',witness_path:root,before_kind:'submodule',after_kind:'folder',before_revision:'1'.repeat(40)};
  const direct={key:'a',name:'Andrei',paths:[root],direct_paths:[root,file],evidence:{[root]:[{...conversion,change:'Deleted'}],[file]:[conversion]}};
  const broad={...direct,paths:[root,file,'farm/merged','dem/old-side'],evidence:{...direct.evidence,
    'farm/merged':[{...witness('own-merge'),kind:'merge',is_merge:true}],
    'dem/old-side':[{...witness('own-on-another-branch'),direct:false,kind:'commit'}]}};
  const leaves=[{...row(root),local:null,remote:{kind:'submodule',relative_path:root},status:'remote-only'},
    {...row(file),remote:null,status:'local-only'},row('farm/merged'),row('dem/old-side')];
  const calls=[],cache=createComparisonAuthorCache(async(command)=>{calls.push(command);return command==='comparison_authors'?[direct]:[broad];});
  const ui=renderer(cache),model=cache.get(scopedComparisonAuthorContext(context,leaves));
  await cache.load(model);await cache.loadIntroductions(model);
  cache.select(model,'a','direct');
  assert.deepEqual(helpers.comparisonViewRows([],leaves,model,{flat:true}).rows,leaves.slice(0,2));
  assert.equal(helpers.comparisonAuthorContributors(leaves[1],model).length,0,'conversion is not proof of personal content authorship');
  const proof=helpers.comparisonAuthorEvidence(leaves[1],model);
  assert.equal(proof[0].item_path,file);assert.equal(proof[0].path,root);
  const html=ui.h.comparisonEvidenceBodyHtml(leaves[1],model,proof);
  for(const text of ['Andrei','Submodule replaced with project folder','Added as part of this folder change','2026-10-25','converted','Project folder','errm_common','View change'])assert.ok(html.includes(text),text);
  assert.match(html,/other authors/);assert.doesNotMatch(html,/No non-merge|unproven|not established/);
  cache.select(model,'a','introduced');
  assert.deepEqual(helpers.comparisonViewRows([],leaves,model,{flat:true}).rows,leaves.slice(0,3));
  assert.deepEqual(helpers.comparisonAuthorEvidence(leaves[3],model),[],'side history alone is not a qualifying merge');
  const folders=[{...row('farm'),local:{kind:'folder',relative_path:'farm'}}, {...row(root),local:{kind:'folder',relative_path:root}}];
  assert.deepEqual(helpers.comparisonViewRows(folders,leaves,model).rows,folders);
  assert.deepEqual(helpers.comparisonViewRows([],leaves,model,{flat:true,folderTerms:[root]}).rows,leaves.slice(0,2));
  assert.equal(calls.length,2,'no new query per converted file or mode switch');
});

test('operation descriptions use witness direction, distinguish add/update/remove and never infer a conversion from a path',()=>{
  for(const [change,before,after,title] of [['Added','absent','submodule','Submodule added'],['Modified','submodule','submodule','Submodule version changed'],['Deleted','submodule','absent','Submodule removed']]) {
    assert.equal(helpers.comparisonChangeDescription({kind:'submodule-update',change,before_kind:before,after_kind:after}).title,title);
  }
  assert.equal(helpers.comparisonChangeDescription({kind:'folder-submodule-conversion',before_kind:'folder',after_kind:'submodule'}).title,'Project folder replaced with submodule');
  assert.equal(helpers.comparisonChangeDescription({kind:'file-change',change:'Added',witness_path:'errm_common'}).title,'File added');
  assert.equal(helpers.comparisonChangeDescription({kind:'merge-folder-submodule-conversion',before_kind:'submodule',after_kind:'folder'}).title,'Submodule replaced with project folder through merge');
});
