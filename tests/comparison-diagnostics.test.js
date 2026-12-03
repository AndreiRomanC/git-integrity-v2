const test = require('node:test');
const assert = require('node:assert/strict');
const {create} = require('../frontend/comparison-diagnostics.js');
const {createComparisonAuthorCache, comparisonViewRows, comparisonAuthorMatches} = require('../frontend/comparison-authors.js');
const path = name => ({relative_path:name, name, status:'modified', local:{relative_path:name,kind:'file'}, remote:{relative_path:name,kind:'file'}});
const rows = ['dem/own','dem/imported','dem/side','farm/other','dem/sub/file'].map(path);
const touch = (commit, extra={}) => ({commit, parent:'base', direct:true, kind:'commit', ...extra});
const author = {key:'email:alice@private.test',name:'Alice', paths:rows.slice(0,3).map(r=>r.relative_path),direct_paths:['dem/own','dem/sub/file'],
  evidence:{'dem/own':[touch('own')], 'dem/side':[touch('side',{direct:false})],
    'dem/sub/file':[touch('conversion',{kind:'folder-submodule-conversion',witness_path:'dem/sub',before_kind:'submodule',after_kind:'folder'})]}};
const integrations = {...author,paths:rows.filter(r=>r.relative_path!=='farm/other').map(r=>r.relative_path),
  evidence:{...author.evidence,'dem/imported':[touch('merge',{kind:'merge',is_merge:true})]}};
function fixture(mode='direct') {
  const cache=createComparisonAuthorCache(()=>{}), model=cache.get({repositoryPath:'/private/repo',leftRevision:'aaa',rightRevision:'bbb'});
  model.authors=[author];model.contributorsByPath=new Map(author.paths.map(path=>[path,new Map([[author.key,author]])]));model.introductions=[integrations];cache.select(model,author.key,mode);
  const options={flat:true,path:'',query:'',filter:'all',folderTerms:[]};
  return {cache,model,input:{channel:'git',snapshot:{left_revision:'aaa',right_revision:'bbb'},model,scopeRows:rows,options,view:comparisonViewRows(rows,rows,model,options)}};
}
function harness(opts={}) {
  const work=[],records=[],batches=[];
  const api=create({authorMatches:comparisonAuthorMatches,send:async batch=>{batches.push(batch);records.push(...batch.map(JSON.parse));},defer:fn=>work.push(fn),...opts});
  async function flush() { for(let i=0;i<2000;i++){while(work.length)work.shift()();await new Promise(r=>setImmediate(r));if(!work.length&&records.at(-1)?.event==='end')return;} }
  return {api,records,batches,flush};
}
test('logs loaded included AND excluded items without opening details; records precise witnesses and no contents/secrets',async()=>{
  const {input}=fixture();const h=harness();
  input.scopeRows[0].content='SECRET BODY';author.evidence['dem/own'][0].repository_path='/private/repo';author.evidence['dem/own'][0].url='https://token@private';
  h.api.capture(input);assert.equal(h.records.length,0);await h.flush();
  const items=h.records.filter(r=>r.event==='item');assert.equal(items.length,5);
  assert.equal(items[0].author_eligible,true);assert.equal(items[0].displayed,true);
  assert.equal(items[0].selected_author_history.witnesses[0].commit,'own');
  assert.ok(items[2].reasons.includes('merged-side-history-not-mainline'));
  assert.equal(items[4].author_eligible,true);assert.equal(items[4].displayed,true);
  assert.ok(items[4].reasons.includes('matches-selected-author-mode'));
  assert.equal(items[4].selected_author_history.witnesses[0].before_kind,'submodule');
  assert.equal(items[4].selected_author_history.witnesses[0].after_kind,'folder');
  assert.equal(h.records[0].filters.selected_author.name,'Alice');
  const json=JSON.stringify(h.records);for(const privateValue of ['SECRET BODY','https://token','/private/repo','alice@private.test'])assert.ok(!json.includes(privateValue));
});
test('distinguishes author eligibility from folder exclusion; same identity across broad/strict views',async()=>{
  const {input,model,cache}=fixture();const h=harness();input.options.folderTerms=['farm'];input.view=comparisonViewRows(rows,rows,model,input.options);
  h.api.capture(input);await h.flush();let own=h.records.find(r=>r.event==='item'&&r.item==='dem/own');
  assert.equal(own.author_eligible,true);assert.equal(own.matches_all_filters,false);assert.equal(own.displayed,false);
  cache.select(model,author.key,'introduced');input.options={...input.options,folderTerms:[]};input.view=comparisonViewRows(rows,rows,model,input.options);
  h.api.capture(input);await h.flush();const views=h.records.filter(r=>r.event==='view');
  assert.equal(views.length,2);assert.equal(views[0].comparison_id,views[1].comparison_id);assert.notEqual(views[0].capture_id,views[1].capture_id);
  const imported=h.records.findLast(r=>r.event==='item'&&r.item==='dem/imported');assert.equal(imported.displayed,true);assert.equal(imported.selected_author_introductions.witnesses[0].is_merge,true);
});
test('captures model selection at render time and suppresses duplicate renders',async()=>{
  const {input,model,cache}=fixture();const h=harness();h.api.capture(input);h.api.capture(input);cache.setMode(model,'all');await h.flush();
  assert.equal(h.records.filter(r=>r.event==='view').length,1);assert.equal(h.records[0].filters.mode,'direct');
});
test('missing history remains unknown, and tree loaded directory is not claimed to be all files',async()=>{
  const {input,model}=fixture();model.authors=null;model.pending=Promise.resolve();input.blocked='Loading';input.scopeRows=null;input.options.flat=false;
  input.view={rows:[rows[0]],candidates:[],matching:[]};const h=harness();h.api.capture(input);await h.flush();
  assert.equal(h.records[0].universe,'loaded-directory-only');assert.equal(h.records[0].attribution.history,'pending');
  const item=h.records.find(r=>r.event==='item');assert.equal(item.author_eligible,null);assert.equal(item.displayed,false);
});
test('bounded UTF8 batches and explicit item truncation for very large comparisons',async()=>{
  const {input}=fixture('all');const many=Array.from({length:10003},(_,i)=>path('dem/'+i));
  input.scopeRows=many;input.view={rows:many,candidates:many,matching:many};const h=harness();h.api.capture(input);await h.flush();
  assert.equal(h.records.filter(r=>r.event==='item').length,10000);assert.equal(h.records.at(-1).omitted_items,3);
  assert.equal(h.records.at(-1).truncated,true);for(const batch of h.batches)assert.ok(batch.reduce((n,r)=>n+Buffer.byteLength(r),0)<=128*1024);
});
test('write failure does not alter comparison',async()=>{
  const {input}=fixture();let failed=false;const h=harness({send:async()=>{throw Error('disk full');},onError:()=>{failed=true;}});
  const original=JSON.stringify(input.view);h.api.capture(input);for(let i=0;i<5;i++){await new Promise(r=>setImmediate(r));} // execute the deferred callback explicitly below
  await h.flush();assert.equal(failed,true);assert.equal(JSON.stringify(input.view),original);
});
test('oversized unicode evidence is explicitly abbreviated without invalid JSON or oversized IPC',async()=>{
  const {input,model}=fixture();const huge='ă'.repeat(2048),evidence=Array.from({length:12},()=>touch('x',{kind:huge,change:huge,side:huge,witness_path:huge,repository_id:huge,before_revision:huge,after_revision:huge}));
  model.authors=[{...author,evidence:{'dem/own':evidence}}];model.introductions=[{...integrations,evidence:{'dem/own':evidence}}];
  const h=harness();h.api.capture(input);await h.flush();
  assert.ok(h.records.find(r=>r.event==='item'&&r.item==='dem/own').diagnostic_detail_truncated);
  for(const batch of h.batches)for(const record of batch){assert.ok(Buffer.byteLength(record)<=48*1024);JSON.parse(record);}
});
test('logging can be disabled completely and does not issue any requests',()=>{
  let requests=0;const api=create({send:()=>requests++,authorMatches:comparisonAuthorMatches,enabled:false});api.capture(fixture().input);assert.equal(requests,0);
});
test('parent submodule update context records the relative gitlink path',async()=>{
  const {input,model}=fixture('introduced');model.context={...model.context,parentComparison:{repositoryPath:'/private/parent',relativePath:'modules/dep',leftRevision:'parent-a',rightRevision:'parent-b'}};
  const h=harness();h.api.capture(input);await h.flush();assert.equal(h.records[0].comparison.parent.module,'modules/dep');
  assert.equal(h.records[0].comparison.parent.left,'parent-a');assert.ok(!JSON.stringify(h.records).includes('/private/parent'));
});
