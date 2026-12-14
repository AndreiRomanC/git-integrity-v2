const test=require('node:test'),assert=require('node:assert/strict');
const {create,describe}=require('../frontend/stashes.js');
class Node {
 constructor(){this.handlers={};this.nodes=new Map();this.dataset={};this.disabled=false;this.textContent='';}
 addEventListener(name,fn){this.handlers[name]=fn;}
 setAttribute(name,value){this[name]=value;}
 querySelector(selector){if(!this.nodes.has(selector))this.nodes.set(selector,new Node());return this.nodes.get(selector);}
 querySelectorAll(){return [];}
}
function harness() {
 const dialog=new Node(),list=new Node(),calls=[],errors=[],messages=[],mutations=[];let rows=[];
 dialog.open=false;dialog.showModal=()=>{dialog.open=true;};dialog.close=()=>{dialog.open=false;dialog.handlers.close?.();};
 Object.defineProperty(list,'innerHTML',{set(html){this.html=html;rows=[...html.matchAll(/data-stash-id="([^"]+)"/g)].map(m=>{const r=new Node();r.dataset.stashId=m[1];return r;});},get(){return this.html;}});
 list.querySelectorAll=()=>rows;
 let scope={repository_path:'/repo',repository_name:'repo',current_branch:'feature',stashes:[{id:'one',index:0,message:'On feature: Saved',timestamp:123},{id:'two',index:1,message:'WIP on main: abcdef0 Older',timestamp:120}]};
 let confirm=async()=>true,custom;
 const fixtureFile={path:'a.txt',status:'Modified',default_source:'index',staged_status:'Modified',worktree_status:'',has_staged_version:true};
 const view=create({dialog,list,invoke:async(command,args)=>{
  calls.push({command,args});if(custom)return custom(command,args);
  if(command==='stash_entry_details')return [fixtureFile];if(command==='list_stashes')return scope;if(command==='apply_stash')return false;
 },confirm:(...args)=>confirm(...args),onMutation:async c=>mutations.push(c),onScope:c=>scope=c,onApplied:async()=>{},onError:e=>errors.push(String(e)),notify:m=>messages.push(m)});
 function click(kind,id='one',source='index') {
  const row=rows.find(r=>r.dataset.stashId===id);const b=new Node();b.dataset={stashFile:'a.txt',source};b.closest=()=>row;
  b.hasAttribute=name=>name===`data-stash-${kind}`;
  list.handlers.click({target:{closest:()=>b}});
 }
 return {dialog,list,calls,errors,messages,mutations,view,click,scope,rows:()=>rows,setConfirm:f=>confirm=f,setInvoke:f=>custom=f};
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
test('stash description keeps message, branch and time distinct',()=>{
 const d=describe({message:'WIP on feature/abc: abcdef01 Fix timing',timestamp:1700000000});assert.equal(d.title,'Fix timing');assert.equal(d.branch,'feature/abc');assert.ok(d.date);
 assert.equal(describe({message:'On main: Custom message'}).title,'Custom message');
});
test('only expanded stash files are read; staged-only files are not hidden',async()=>{
 const h=harness();h.view.open(h.scope);await tick();assert.equal(h.calls.length,1);assert.equal(h.calls[0].args.stashId,'one');assert.match(h.rows()[0].querySelector('[data-stash-files]').innerHTML,/Staged only/);
 h.click('expand','two');await tick();assert.equal(h.calls.at(-1).args.stashId,'two');
});
test('cancelled restore does not mutate; confirmed restore pins identity and saved source',async()=>{
 const h=harness();h.view.open(h.scope);await tick();h.setConfirm(async()=>false);h.click('file');await tick();assert.equal(h.calls.filter(c=>c.command==='restore_stash_paths').length,0);
 h.setConfirm(async()=>true);h.click('file');await tick();
 assert.deepEqual(h.calls.find(c=>c.command==='restore_stash_paths').args,{repositoryPath:'/repo',stashIndex:0,stashId:'one',paths:['a.txt'],source:'index'});assert.equal(h.calls.filter(c=>c.command==='drop_stash').length,0);
});
test('pending confirmation pins repository and refuses a second operation',async()=>{
 const h=harness();h.view.open(h.scope);await tick();const answer=deferred();h.setConfirm(()=>answer.promise);h.click('drop');h.click('drop');h.view.open({...h.scope,repository_path:'/other'});answer.resolve(true);await tick();
 const drops=h.calls.filter(c=>c.command==='drop_stash');assert.equal(drops.length,1);assert.equal(drops[0].args.repositoryPath,'/repo');assert.equal(drops[0].args.stashId,'one');
});
test('old async file results cannot populate a newly opened repository',async()=>{
 const h=harness(),old=deferred();h.setInvoke(async(command,args)=>args.repositoryPath==='/repo'?old.promise:[{path:'correct.c',status:'Added',default_source:'worktree'}]);h.view.open(h.scope);h.view.open({...h.scope,repository_path:'/other'});await tick();old.resolve([{path:'wrong.c',status:'Added',default_source:'worktree'}]);await tick();
 const html=h.rows()[0].querySelector('[data-stash-files]').innerHTML;assert.match(html,/correct.c/);assert.doesNotMatch(html,/wrong.c/);
});
test('apply keeps backup and failures remain visible without running Drop',async()=>{
 const h=harness();h.view.open(h.scope);await tick();h.click('apply');await tick();assert.equal(h.calls.filter(c=>c.command==='apply_stash').length,1);assert.equal(h.calls.filter(c=>c.command==='drop_stash').length,0);assert.equal(h.dialog.open,false);
 h.view.open(h.scope);await tick();h.setInvoke(async(command)=>{if(command==='restore_stash_paths')throw Error('Local work protected');if(command==='list_stashes')return h.scope;return [];});h.click('file');await tick();assert.deepEqual(h.errors,['Error: Local work protected']);assert.equal(h.dialog.open,true);assert.equal(h.dialog.querySelector('#stashesFeedback').hidden,false);assert.match(h.dialog.querySelector('#stashesFeedback').textContent,/Local work protected/);
});
