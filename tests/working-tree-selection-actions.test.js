const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const app=fs.readFileSync(require('node:path').join(__dirname,'../frontend/app.js'),'utf8');
const source=name=>app.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n}`))[0];
const plain=x=>JSON.parse(JSON.stringify(x));
function fixture(){
 const events=[],state={repository:{path:'/repo',head_oid:'head'},currentPath:'',view:'explorer'},context={path:'/repo',head:'head',generation:1};
 const c={state,repoOpenGeneration:1,GitDrillDownSubmoduleLocation:require('../frontend/submodule-location.js'),directoryCache:{clear:()=>events.push(['clear'])},
  invoke:async(name,args)=>{events.push([name,plain(args)]);return name==='preview_local_deletion'?[{path:'/repo/a.c',fingerprint:'v1'}]:name==='trash_local_items'?{removed:['/repo/a.c'],failed:[]}:name==='restore_selected_from_head'?1:{};},
  customConfirm:async()=>true,flushPendingTogglesNow:async()=>events.push(['flush']),runStagingOperation:async(fn)=>{events.push(['queue']);await fn();events.push(['queue-done']);},
  status:()=>{},requestRepositoryStatusRefresh:async()=>events.push(['refresh'])};vm.createContext(c);vm.runInContext(source('applyWorkingTreeSelection'),c);return{c,context,events,run:kind=>c.applyWorkingTreeSelection(kind,['a.c'],context,()=>true)};
}
test('bulk stage and unstage use one existing batched command for exactly the selected paths',async()=>{
 for(const kind of ['stage','unstage']){const f=fixture();await f.run(kind);assert.deepEqual(f.events.find(e=>e[0]===`${kind}_files`),[`${kind}_files`,{path:'/repo',files:['a.c']}]);assert.equal(f.events.filter(e=>e[0]==='refresh').length,1);assert.equal(f.events[0][0],'flush');assert.ok(f.events.findIndex(e=>e[0]==='refresh')<f.events.findIndex(e=>e[0]==='queue-done'),'Commit waits for refreshed staging state');}
});
test('restore passes pinned HEAD and only selected file paths; cancel does nothing',async()=>{
 const f=fixture();await f.run('restore');assert.deepEqual(f.events.find(e=>e[0]==='restore_selected_from_head'),['restore_selected_from_head',{repositoryPath:'/repo',expectedHead:'head',paths:['a.c']}]);
 const canceled=fixture();canceled.c.customConfirm=async()=>false;await canceled.run('restore');assert.deepEqual(canceled.events,[]);
});
test('delete reviews exact absolute paths and never mutates after cancellation or navigation',async()=>{
 const f=fixture();await f.run('trash');assert.deepEqual(f.events.find(e=>e[0]==='preview_local_deletion'),['preview_local_deletion',{paths:['/repo/a.c']}]);assert.deepEqual(f.events.find(e=>e[0]==='trash_local_items')[1],{targets:[{path:'/repo/a.c',fingerprint:'v1'}]});
 for(const cancelled of [true,false]){const g=fixture();g.c.customConfirm=async()=>{if(!cancelled)g.c.state.repository.path='/elsewhere';return !cancelled;};await g.run('trash');assert.equal(g.events.length,1);assert.equal(g.events[0][0],'preview_local_deletion');}
});
test('failed mutation refreshes state without retrying the write',async()=>{
 const f=fixture();f.c.invoke=async(name)=>{f.events.push([name]);throw Error('locked');};await assert.rejects(f.run('restore'),/locked/);assert.equal(f.events.filter(e=>e[0]==='restore_selected_from_head').length,1);assert.equal(f.events.filter(e=>e[0]==='refresh').length,1);
});
test('Branch Map retains immutable commit IDs while carrying real branch labels into root and submodule comparisons',async()=>{
 for(const submodule of [false,true]){const calls=[];const c={activeRepositoryContext:()=>({path:'/repo',isSubmodule:submodule,name:'dep',relativePath:'modules/dep'}),graphBranchRefsForCommit:id=>id==='a'?[{name:'feature/a'},{name:'origin/feature/a'}]:[{name:'origin/main'}],openRepositoryRevisionCompare:(...args)=>calls.push(args),openSubmoduleCompareFromEntry:(...args)=>calls.push(args)};vm.createContext(c);vm.runInContext(source('openGraphRevisionCompare'),c);await c.openGraphRevisionCompare('a','b');
  if(submodule)assert.deepEqual(plain(calls[0][1]),{leftRef:'a',rightRef:'b',refLabels:{a:['feature/a','origin/feature/a'],b:['origin/main']}});
  else{assert.deepEqual(calls[0].slice(0,2),['a','b']);assert.deepEqual(plain(calls[0][5]),{a:['feature/a','origin/feature/a'],b:['origin/main']});}
 }
});
