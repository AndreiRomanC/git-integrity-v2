const test = require('node:test');
const assert = require('node:assert/strict');
const Csv = require('../frontend/comparison-csv.js');
const H = require('../frontend/comparison-authors.js');
function parse(text) {
  assert.ok(text.startsWith('\ufeffsep=,\r\n'));
  const records=[];let record=[],field='',quoted=false;
  for(let i=8;i<text.length;i++) {
    const c=text[i];
    if(c==='"') {
      if(quoted && text[i+1]==='"'){field+='"';i++;}else quoted=!quoted;
    } else if(c===',' && !quoted){record.push(field);field='';}
    else if(c==='\r' && text[i+1]==='\n' && !quoted){record.push(field);records.push(record);record=[];field='';i++;}
    else field+=c;
  }
  assert.equal(quoted,false);assert.equal(field,'');
  const [header,...rows]=records;assert.ok(rows.every(row=>row.length===header.length));
  return rows.map(row=>Object.fromEntries(header.map((key,i)=>[key,row[i]])));
}
const row = (path,status='modified',kind='file') => ({relative_path:path,name:path.split('/').pop(),status,local:{relative_path:path,kind},remote:{relative_path:path,kind}});
const report = rows => ({rows,repository:'/repo',path:'work',left:'a'.repeat(40),right:'b'.repeat(40),changeFilter:'all',folderTerms:[],query:'',exportedAt:'2026-11-28T10:00:00.000Z'});

test('CSV exports exactly the displayed intersection of folder, author, change-type and text filters, in order', async()=>{
  const rows=[row('work/dem/a.c'),row('work/farm/a.c'),row('work/dem/b.h'),row('work/dem/deleted.c','local-only'),row('work/diagcom/c.c')];
  const author={key:'a',name:'Andrei',email:'a@test',paths:rows.slice(0,4).map(r=>r.relative_path),direct_paths:rows.slice(0,4).map(r=>r.relative_path),evidence:{}};
  for(const path of author.paths)author.evidence[path]=[{commit:'proof',parent:'base',kind:'file-change',direct:true,side:'right'}];
  const cache=H.createComparisonAuthorCache(async()=>[author]);const model=cache.get({repositoryPath:'/repo',leftRevision:'a',rightRevision:'b'});await cache.load(model);cache.select(model,'a','direct');
  const options={flat:true,folderTerms:['work/dem'],query:'.c',filter:'modified'};
  const shown=H.comparisonViewRows(rows,rows,model,options).rows;
  const data=parse(Csv.build({...report(shown),model,folderTerms:options.folderTerms,query:options.query,changeFilter:options.filter}));
  assert.deepEqual(data.map(r=>r.Path),shown.map(r=>r.relative_path));assert.deepEqual(data.map(r=>r.Path),['work/dem/a.c']);
  assert.equal(data[0]['Author filter'],'Author changes: Andrei <a@test>');assert.equal(data[0]['Folder filters'],'work/dem');
  assert.equal(data[0]['Search'],'.c');assert.equal(data[0]['Change filter'],'Modified');assert.match(data[0]['Evidence commits'],/proof/);
});

test('quotes, commas, semicolons, line breaks and diacritics survive as single cells',()=>{
  const path='dem/șir, "test";\nline.c';const data=parse(Csv.build({...report([row(path)]),repository:'D:\\proiect\\șir'}));
  assert.equal(data.length,1);assert.equal(data[0].Path,path);assert.equal(data[0].Repository,'D:\\proiect\\șir');
  assert.equal(data[0]['Exported at (UTC)'],'2026-11-28T10:00:00.000Z');
});

test('spreadsheet expressions and numeric-looking IDs are exported as literal text',()=>{
  for(const value of ['=HYPERLINK("x")',' +cmd','-cmd','@SUM(1,2)','\t=1','\n=1','\u0000=1','1234567890123456789012345678901234567890','1e40']) {
    const data=parse(Csv.build({...report([row(value)]),left:value}))[0];
    assert.equal(data.Path,"'"+value);assert.equal(data['Compared old commit'],"'"+value);
  }
});

test('one-sided items, aliases, submodule SHAs and working-tree labels retain endpoint meaning',()=>{
  const added={...row('new','remote-only'),local:null};const removed={...row('old','local-only'),remote:null};
  const renamed=row('new-name');renamed.local.relative_path='old-name';
  const unit=row('modules/unit','modified','submodule');unit.local.revision='c'.repeat(40);unit.remote.revision='d'.repeat(40);
  const data=parse(Csv.build({...report([added,removed,renamed,unit]),left:'Working tree (HEAD at comparison: abc)'}));
  assert.equal(data[0].Change,'Added');assert.equal(data[0]['Old path'],'');assert.equal(data[0]['Old type'],'Absent');
  assert.equal(data[1].Change,'Deleted');assert.equal(data[1]['New path'],'');
  assert.equal(data[2]['Old path'],'old-name');assert.equal(data[2]['New path'],'new-name');
  assert.equal(data[3]['Old commit'],unit.local.revision);assert.equal(data[3]['New commit'],unit.remote.revision);
  assert.match(data[0]['Compared old commit'],/^Working tree/);
});

test('merge reports distinguish the selected integrator from file contributors and do not load more history',()=>{
  const model={mode:'introduced',selected:'integrator',authors:[{key:'writer',name:'Maria',paths:['f']}],introductions:[{key:'integrator',name:'Andrei',paths:['f'],evidence:{f:[{commit:'merge-id',parent:'first-parent',kind:'merge',repository_path:'/repo'}]}}]};
  const data=parse(Csv.build({...report([row('f')]),model}))[0];
  assert.equal(data['Author filter'],'Author changes + merges: Andrei');assert.equal(data['Contributors'],'Maria');
  assert.match(data['Included because'],/Brought in by this author’s merge, compared with its first parent/);assert.match(data['Evidence commits'],/merge-id/);
  assert.ok(!Object.hasOwn(data,'History metadata'));
  assert.equal(Object.keys(data).length,21);
  const incomplete=parse(Csv.build({...report([row('f')]),model:{...model,authors:null}}))[0];
  assert.equal(incomplete['Contributors'],'Not loaded');
  const unloaded=parse(Csv.build(report([row('f')])))[0];assert.ok(!Object.hasOwn(unloaded,'History metadata'));assert.equal(unloaded['Contributors'],'Not loaded');
});

function button(){return{disabled:true,hidden:true,title:'',attrs:{},addEventListener(_,fn){this.click=fn;},setAttribute(k,v){this.attrs[k]=v;},removeAttribute(k){delete this.attrs[k];}};}
test('export freezes the displayed CSV before the save dialog, ignores double clicks and restores the current state',async()=>{
  const b=button();const saved=[],finished=[];let finish;
  const control=Csv.controller(b,{save:csv=>{saved.push(csv);return new Promise(resolve=>{finish=resolve;});},success:(...args)=>finished.push(args),cancel:()=>assert.fail(),failure:error=>assert.fail(error)});
  control.set(report([row('first')]),true);assert.equal(b.disabled,false);
  const pending=b.click();assert.equal(b.disabled,true);await Promise.resolve();assert.equal(saved.length,1);await b.click();assert.equal(saved.length,1);
  control.set({...report([row('second')]),left:'different'},true);assert.equal(b.disabled,true);
  finish('/out.csv');await pending;assert.equal(b.disabled,false);assert.deepEqual(finished,[['/out.csv',1]]);
  assert.deepEqual(parse(saved[0]).map(r=>r.Path),['first']);assert.equal(parse(saved[0])[0]['Compared old commit'],'a'.repeat(40));
});

test('empty, hidden, failed or pending filtered results cannot export partial or stale rows',async()=>{
  const b=button();let calls=0;const control=Csv.controller(b,{save:async()=>{calls++;return null;},success:()=>assert.fail(),cancel(){},failure:()=>assert.fail()});
  control.set(report([]),true);assert.equal(b.disabled,true);
  for(const model of [{mode:'direct',selected:'a',authors:null},{mode:'direct',selected:'a',authors:[],error:'unavailable'},
    {mode:'introduced',selected:'a',introductions:[],introductionPending:Promise.resolve()}, {mode:'introduced',selected:'',introductions:[]}]) {
    control.set({...report([row('f')]),model},true);assert.equal(b.disabled,true);await b.click();
  }
  control.set(report([row('f')]),false);assert.equal(b.hidden,true);assert.equal(b.disabled,true);await b.click();assert.equal(calls,0);
  control.set(null,true);assert.equal(b.disabled,true);
});

test('cancel and save errors leave the comparison available for another export',async()=>{
  for(const fail of [false,true]) {
    const b=button();let cancelled=0,errors=0;
    const control=Csv.controller(b,{save:async()=>{if(fail)throw new Error('disk full');return null;},success:()=>assert.fail(),cancel:()=>cancelled++,failure:()=>errors++});
    control.set(report([row('f')]),true);await b.click();assert.equal(b.disabled,false);assert.equal(b.attrs['aria-busy'],undefined);
    assert.equal(cancelled,fail?0:1);assert.equal(errors,fail?1:0);
  }
});


test('large reports yield to the UI and preserve the same CSV bytes',async()=>{
  const data=report(Array.from({length:1600},(_,i)=>row(`folder/file-${i}`)));
  let yields=0;const csv=await Csv.buildAsync(data,async()=>{yields++;});
  assert.equal(yields,3);assert.equal(csv,Csv.build(data));assert.equal(parse(csv).length,1600);
});


test('a pending search is applied before capturing CSV; no matches never export stale rows',async()=>{
  for(const empty of [false,true]) {
    const b=button(),saved=[];let control;
    control=Csv.controller(b,{prepare:()=>control.set({...report(empty?[]:[row('filtered')]),query:'filtered'},true),
      save:async csv=>{saved.push(csv);return 'out.csv';},success(){},cancel:()=>assert.fail(),failure:()=>assert.fail()});
    control.set(report([row('stale')]),true);await b.click();
    assert.equal(saved.length,empty?0:1);
    if(!empty){const rows=parse(saved[0]);assert.equal(rows[0].Path,'filtered');assert.equal(rows[0]['Search'],'filtered');}
  }
});


test('CSV exports the same mainline and own-merge population; standalone side history is excluded',async()=>{
  const rows=['mainline','side','merge'].map(p=>row('dem/'+p));
  const evidence=Object.fromEntries(rows.map((r,i)=>[r.relative_path,[{commit:'proof-'+i,parent:'base',date:'2026-12-02',change:'Added',kind:i===2?'merge':'commit',direct:i!==1,is_merge:i===2}]]));
  const cache=H.createComparisonAuthorCache(async()=>[{key:'a',name:'Andrei',paths:rows.map(r=>r.relative_path),evidence}]);
  const model=cache.get({repositoryPath:'/repo',leftRevision:'a',rightRevision:'b'});
  await cache.loadIntroductions(model);cache.select(model,'a','introduced');
  const visible=H.comparisonViewRows([],rows,model,{flat:true,folderTerms:['dem']}).rows;
  const data=parse(Csv.build({...report(visible),model}));
  assert.deepEqual(data.map(r=>r.Path),['dem/mainline','dem/merge']);
  assert.match(data[0]['Included because'],/File added/);
  assert.match(data[1]['Included because'],/File added through merge/);
  assert.match(data[0]['Evidence commits'],/proof-0 · 2026-12-02/);
});


test('CSV marks non-submodules explicitly and distinguishes absence from unavailable submodule commits',()=>{
  const ordinary=row('src/file.c'),folder=row('src','modified','folder'),module=row('module','modified','submodule');
  const removed={...row('old-module','local-only','submodule'),remote:null};removed.local.revision='e'.repeat(40);
  const rows=parse(Csv.build(report([ordinary,folder,module,removed])));
  assert.equal(rows[0]['Old commit'],'Unavailable');assert.equal(rows[1]['Old commit'],'N/A');
  assert.equal(rows[2]['Old commit'],'Unavailable');
  assert.equal(rows[3]['Old commit'],'e'.repeat(40));assert.equal(rows[3]['New commit'],'Absent');
  assert.ok(!Object.keys(rows[0]).some(k=>/snapshot|metadata/i.test(k)));
});

test('Merges only CSV retains filtered rows and selected author merge evidence without loading provenance',()=>{
  const model={mode:'merged',selected:'integrator',authors:[{key:'writer',name:'Maria',paths:['dem/f']}],introductions:[{key:'integrator',name:'Andrei',paths:['dem/f'],evidence:{'dem/f':[
    {commit:'ordinary',kind:'commit',direct:true},{commit:'merge-id',parent:'p',kind:'merge',is_merge:true},
  ]}}]};
  const report={rows:[row('dem/f')],model,repository:'/repo',left:'left',right:'right',folderTerms:['dem'],changeFilter:'all'};
  const data=parse(Csv.build(report))[0];
  assert.equal(data['Author filter'],'Merges only: Andrei');assert.equal(data['Contributors'],'Maria');
  assert.equal(data['Folder filters'],'dem');assert.match(data['Evidence commits'],/merge-id/);assert.doesNotMatch(data['Evidence commits'],/ordinary/);
});


test('CSV keeps conversion files after author and folder filtering with the same operation, date and source commit',async()=>{
 const event={commit:'a81e0e0f1234567890',parent:'parent',date:'2026-11-17',direct:true,kind:'folder-submodule-conversion',change:'Added',witness_path:'errm_common',before_kind:'submodule',after_kind:'folder'};
 const author={key:'a',name:'Andrei',paths:['other'],direct_paths:['errm_common/file','other'],evidence:{'errm_common/file':[event],other:[{...event,kind:'file-change',witness_path:'other'}]}};
 const cache=H.createComparisonAuthorCache(async()=>[author]),model=cache.get({repositoryPath:'/repo',leftRevision:'new',rightRevision:'old'});
 await cache.load(model);cache.select(model,'a','direct');
 const leaves=[row('errm_common/file'),row('other')];
 const visible=H.comparisonViewRows([],leaves,model,{flat:true,folderTerms:['errm_common']}).rows;
 const data=parse(Csv.build({...report(visible),model,folderTerms:['errm_common']}));
 assert.equal(data.length,1);assert.equal(data[0].Path,'errm_common/file');
 assert.match(data[0]['Included because'],/Submodule replaced with project folder/);
 assert.match(data[0]['Included because'],/Added as part of this folder change/);
 assert.equal(data[0]['Evidence commits'],'a81e0e0f1234567890 · 2026-11-17');
 assert.equal(data[0]['Folder filters'],'errm_common');
});


test('item commits are separate from compared endpoints and contributor evidence',()=>{
  const data=report([row('dem/file'),row('dem/module','modified','submodule')]);
  data.rows[1].local.revision='c'.repeat(40);data.rows[1].remote.revision='d'.repeat(40);
  const enriched=Csv.withMetadata(data,[{old:{commit:'old-file',note:'Last file change'},new:{commit:'new-file',note:'Last file change'}},
    {old:{commit:'parent-wrong'},new:{commit:'parent-wrong'}}]);
  const records=parse(Csv.build(enriched));
  assert.equal(records[0]['Old commit'],'old-file');assert.equal(records[0]['New commit'],'new-file');
  assert.equal(records[0]['Compared old commit'],data.left);assert.equal(records[0]['Compared new commit'],data.right);
  assert.equal(records[1]['Old commit'],'c'.repeat(40));assert.equal(records[1]['New commit'],'d'.repeat(40));
  assert.ok(Object.keys(records[0]).every(key=>!(/left|right/i.test(key))));
  assert.deepEqual(Csv.metadataRequest(data).items,[{old_path:'dem/file',new_path:'dem/file'},{old_path:'dem/module',new_path:'dem/module'}]);
  assert.throws(()=>Csv.withMetadata(data,[]),/does not match/);
});

test('metadata enrichment freezes rows, endpoints and folder filters across navigation',async()=>{
  const b=button();let resolve,seen,saved;
  const control=Csv.controller(b,{enrich:async report=>{seen=report;await new Promise(r=>resolve=r);return Csv.withMetadata(report,[{old:{commit:'old'},new:{commit:'new'}}]);},
    save:async csv=>{saved=parse(csv);return 'out.csv';},success(){},cancel:()=>assert.fail(),failure:error=>assert.fail(error)});
  const first={...report([row('dem/config/f')]),folderTerms:['dem','dem/config']};
  control.set(first,true);const pending=b.click();
  control.set(report([row('elsewhere')]),true);first.folderTerms.push('changed');
  assert.deepEqual(seen.folderTerms,['dem','dem/config']);resolve();await pending;
  assert.equal(saved[0].Path,'dem/config/f');assert.equal(saved[0]['Old commit'],'old');
  assert.equal(saved[0]['Folder filters'],'dem; dem/config');
});

test('download exports exactly the filtered list with old/new paths and absent sides',()=>{
  const added={...row('dem/config/add','remote-only'),local:null},deleted={...row('dem/config/delete','local-only'),remote:null};
  const rows=[row('dem/root'),added,deleted,row('dem/config/deep/file'),row('fim/config/skip')];
  const visible=H.comparisonViewRows([],rows,null,{flat:true,folderTerms:['dem','dem/config'],query:'',filter:'all'}).rows;
  const data={...report(visible),folderTerms:['dem','dem/config']};
  assert.deepEqual(visible.map(r=>r.relative_path),['dem/config/add','dem/config/delete','dem/config/deep/file']);
  const sources=Csv.downloadSources(data);
  assert.deepEqual(sources[0].paths,['dem/config/delete','dem/config/deep/file']);
  assert.deepEqual(sources[1].paths,['dem/config/add','dem/config/deep/file']);
  assert.equal(sources[0].revision,data.left);assert.equal(sources[1].revision,data.right);
  assert.ok(sources.every(s=>s.kind==='selected-revision'));
  assert.deepEqual(parse(Csv.build(data)).map(r=>r.Path),visible.map(r=>r.relative_path));
  assert.equal(Csv.downloadSources({...data,rows:[]}),null);
  assert.equal(Csv.downloadSources({...data,left:'main'}),null);
});


test('Same CSV and Download contain exactly visible identical items with honest explanations', () => {
  const all=[row('dem/config/same.c','same'),row('dem/changed.c'),row('fim/same.c','same')];
  const visible=H.comparisonViewRows([],all,null,{flat:true,filter:'same',folderTerms:['dem']}).rows;
  const r={...report(visible),changeFilter:'same',folderTerms:['dem']};
  const data=parse(Csv.build(r));assert.equal(data.length,1);
  assert.equal(data[0].Change,'Same');assert.equal(data[0]['Included because'],'Identical in the compared versions');
  assert.equal(data[0]['Change filter'],'Same');assert.equal(data[0]['Author filter'],'Any author');
  assert.deepEqual(Csv.downloadSources(r).map(source=>source.paths),[['dem/config/same.c'],['dem/config/same.c']]);
  assert.equal(parse(Csv.build({...r,changeFilter:'all-files'}))[0]['Change filter'],'All files');
});
