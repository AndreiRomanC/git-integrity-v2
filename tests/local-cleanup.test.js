const test=require('node:test'),assert=require('node:assert/strict');
const {create,describeTracking}=require('../frontend/local-cleanup.js');
function harness(invoke,confirm=async()=>true){
 class Node {
  constructor(){this.handlers={};this.nodes=new Map();this.innerHTML='';this.value='';this.textContent='';}
  addEventListener(name,fn){this.handlers[name]=fn;}
  querySelector(selector){if(!this.nodes.has(selector))this.nodes.set(selector,new Node());return this.nodes.get(selector);}
  querySelectorAll(){return [];}
  showModal(){this.open=true;}close(){this.open=false;}
  fire(name,props={}){return this.handlers[name]?.({target:this,preventDefault(){},...props});}
 }
 const notifications=[],mutations=[];const doc={body:{append(node){doc.dialog=node;}},createElement:()=>new Node()};
 const control=create({invoke,confirm,notify:(...args)=>notifications.push(args),onMutation:paths=>mutations.push(paths),document:doc});
 return {control,doc,notifications,mutations,node:key=>doc.dialog.querySelector(`[data-cleanup-${key}]`)};
}
const item=(i,ext='bak')=>({path:`/repo/file${i}.${ext}`,name:`file${i}.${ext}`,reason:'Backup filename',git_state:i===0?'tracked':'untracked',fingerprint:`scan-${i}`,size:1});
const report=items=>({root:'/repo',items,checked:items.length,skipped:0,truncated:false});

test('cleanup is opt-in and Select all includes every match beyond the visible page',async()=>{
 const calls=[],items=Array.from({length:205},(_,i)=>item(i));let confirmation;
 const h=harness(async(command,args)=>{calls.push([command,args]);return command==='scan_local_cleanup'?report(items):{removed:items.map(i=>i.path),failed:[]};},async(message)=>{confirmation=message;return true;});
 assert.equal(calls.length,0);await h.control.open('/repo');
 assert.deepEqual(calls[0],['scan_local_cleanup',{path:'/repo',includeRepositories:true}]);
 assert.ok(h.node('delete').disabled);assert.match(h.node('list').innerHTML,/Show next 5/);
 h.node('all').checked=true;h.node('all').fire('change');assert.match(h.node('delete').textContent,/205/);
 await h.node('delete').fire('click');assert.equal(calls[1][1].targets.length,205);assert.equal(calls[1][1].targets[0].fingerprint,'scan-0');
 assert.match(confirmation,/1 are tracked/);assert.equal(h.mutations.length,1);assert.match(h.node('list').innerHTML,/No matching/);assert.ok(h.node('delete').disabled);
});

test('search clears hidden selections; only selected matches are deleted and the rest remain',async()=>{
 const items=[item(0),item(1,'tmp'),item(2,'tmp')],calls=[];
 const h=harness(async(command,args)=>{calls.push([command,args]);return command==='scan_local_cleanup'?report(items):{removed:args.targets.map(i=>i.path),failed:[]};});
 await h.control.open('/repo');h.node('all').checked=true;h.node('all').fire('change');
 h.node('search').value='.tmp';h.node('search').fire('input');assert.ok(h.node('delete').disabled);
 h.node('list').fire('change',{target:{dataset:{cleanupPath:items[1].path},checked:true}});
 await h.node('delete').fire('click');assert.deepEqual(calls[1][1].targets,[{path:items[1].path,fingerprint:'scan-1'}]);
 assert.match(h.node('list').innerHTML,/file2.tmp/);assert.doesNotMatch(h.node('list').innerHTML,/file1.tmp/);
 h.node('search').value='';h.node('search').fire('input');assert.match(h.node('list').innerHTML,/file0.bak/);
});

test('cancelled confirmation never deletes; partial failures retain remaining files for review',async()=>{
 const calls=[];let allow=false;const items=[item(0),item(1),item(2)];
 const h=harness(async(command,args)=>{calls.push(command);return command==='scan_local_cleanup'?report(items):{removed:[items[0].path],failed:['file1 is held']};},async()=>allow);
 await h.control.open('/repo');h.node('all').checked=true;h.node('all').fire('change');await h.node('delete').fire('click');
 assert.deepEqual(calls,['scan_local_cleanup']);assert.equal(h.node('all').checked,true);
 allow=true;await h.node('delete').fire('click');assert.match(h.node('list').innerHTML,/file1.bak/);assert.match(h.node('list').innerHTML,/file2.bak/);
 assert.ok(h.node('delete').disabled);assert.match(h.notifications.at(-1)[0],/Stopped/);
});

test('late scans and scans closed by the user cannot replace the current review',async()=>{
 let finishFirst,finishSecond;const h=harness((_c,{path})=>new Promise(resolve=>path==='/one'?finishFirst=resolve:finishSecond=resolve));
 const one=h.control.open('/one'),two=h.control.open('/two');finishSecond(report([item(2)]));await two;
 finishFirst(report([item(1)]));await one;assert.match(h.node('list').innerHTML,/file2.bak/);assert.doesNotMatch(h.node('list').innerHTML,/file1.bak/);
 const next=h.control.open('/two');h.node('close').fire('click');finishSecond(report([item(3)]));await next;assert.equal(h.doc.dialog.open,false);assert.doesNotMatch(h.node('list').innerHTML,/file3.bak/);
});

test('unknown tracking and folder summaries are distinct from an untracked file',()=>{
 assert.equal(describeTracking('untracked').text,'Untracked');assert.equal(describeTracking('untracked-folder').text,'No tracked files');
 assert.match(describeTracking('untracked-folder').title,/enclosing repository/);assert.equal(describeTracking('unavailable').text,'Git unknown');assert.equal(describeTracking('repository').text,'Repository');
});
