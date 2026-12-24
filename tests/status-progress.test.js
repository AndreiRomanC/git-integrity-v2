'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const progress = require('../frontend/status-progress.js');
const navigation = require('../frontend/navigation-refresh.js');
const app = fs.readFileSync(require('node:path').join(__dirname, '../frontend/app.js'), 'utf8');
const source = name => app.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n}`))[0];
class Channel { constructor() { this.id = 42; } }
const repository = {path:'/secret', head_oid:'abc', current_branch:'main'};
const modules = ['lib/a','lib/b','lib/missing','other/a'];
const parent = { phase:'parent', total:4, checked:[], count:1, changes:[{path:'driver.c', status:'M', staged:true}] };
const batch = { phase:'batch', total:4, checked:modules.slice(0,3), count:2, changes:[{path:'lib/a',status:'M',staged:false}] };

function subscription() {
  const hints = [], frames = [], logs = [];
  let active = true;
  const options = {Channel, repository, folder:'', modules, current:()=>active, log:line=>logs.push(line),
    paint:data=>frames.push(data?.label), prioritize:async hint=>hints.push(hint)};
  const listener=progress.watch(options);
  return { listener, options, frames, hints, logs, expire:()=>active=false, send:listener.args.statusPreview.channel.onmessage };
}

test('parent and module changes stay provisional, without inferring the contents of a module or a missing checkout',()=>{
  const { listener, send, frames, logs } = subscription();
  assert.equal(listener.current(),null);
  send(parent);
  const view=listener.current();
  assert.equal(view.hint({relative_path:'driver.c'}).staged,true);
  assert.equal(view.hint({relative_path:'lib/a'}),null);
  assert.equal(view.hint({relative_path:'other/a'}),null);
  send(batch);
  assert.equal(view.hint({relative_path:'lib/a'}).status,'M');
  assert.equal(view.hint({relative_path:'lib'}).status,'•');
  assert.equal(view.hint({relative_path:'lib/a/inside.c'}),null);
  assert.equal(view.hint({relative_path:'lib/b'}).checked,true);
  assert.equal(view.hint({relative_path:'lib/missing',submodule_state:'no_marker'}),null);
  assert.equal(view.hint({relative_path:'lib2'}),null);
  assert.deepEqual(frames,['Submodules 0/4','Submodules 3/4']);
  assert.doesNotMatch(logs.join(' '),/secret|lib\/a|driver\.c/);
  send({phase:'fallback'});
  assert.equal(listener.current(),null);
  assert.equal(frames.at(-1),undefined);
});

test('folder hints follow navigation, never restart work or publish late messages after a switch',()=>{
  for (const close of [false,true]) {
    const {listener, send, hints, frames, expire} = subscription();
    listener.focus('lib'); listener.focus('lib'); listener.focus('lib/b');
    assert.deepEqual(hints,[{channelId:42,folder:'lib'},{channelId:42,folder:'lib/b'}]);
    send(parent);
    if(close)listener.close();else expire();
    send(batch); listener.focus('other');
    assert.equal(listener.current(),null);
    assert.equal(hints.length,2);
    assert.deepEqual(frames,['Submodules 0/4']);
  }
});

test('plain repositories and environments without a channel keep the original IPC path',()=>{
  const {options}=subscription();
  for (const omit of [{Channel:undefined},{modules:[]},{repository:{...repository,head_oid:''}}]) {
    assert.equal(progress.watch({...options,...omit}),null);
  }
});
test('a bounded preview does not call an omitted changed submodule clean',()=>{
  const {listener, send}=subscription();
  send(parent);send({...batch,changes:[]});
  assert.equal(listener.current().hint({relative_path:'lib/a'}),null);
  assert.equal(listener.current().count,2);
});

function opening() {
  const state={repository,submodule_paths:modules,changes:[],statusReady:false,view:'history',commits:[],currentPath:''};
  const calls=[], renders=[], errors=[], logs=[];
  const context = {state,repoOpenGeneration:1,performance,jsPerfLog:(label)=>logs.push(label),
    window:{__TAURI__:{core:{Channel}},GitDrillDownStatusProgress:progress},
    updateChangeBadge(){}, render(){renders.push('complete');}, paintStatusPreview:view=>renders.push(view?.label),
    ipcDiagnostics:null, status(){},handleError:e=>errors.push(e),
    invoke:(command,args)=>new Promise((resolve,reject)=>calls.push({command,args,resolve,reject}))};
  vm.createContext(context);
  for(const name of ['completeRepositoryOpenStatus','startStatusPreview','refreshChangesLightweight'])vm.runInContext(source(name),context);
  const pending=context.completeRepositoryOpenStatus('/secret',1,performance.now());
  const channel=calls[0].args.statusPreview.channel;
  return {state,context,calls,renders,errors,pending,channel,logs};
}

test('one initial scan owns verification, including while Working tree is open, even at 100% progress',async()=>{
  const h=opening();
  h.channel.onmessage(parent);h.channel.onmessage(batch);
  h.channel.onmessage({phase:'batch',checked:['other/a'],total:4,count:2,changes:[]});
  await h.context.refreshChangesLightweight();
  assert.deepEqual(h.calls.map(c=>c.command),['refresh_status']);
  assert.equal(h.state.statusReady,false);
  assert.deepEqual(h.state.changes,[]);
  const full=[...parent.changes,...batch.changes];
  h.calls[0].resolve(full);await h.pending;
  assert.equal(h.state.statusReady,true);
  assert.equal(h.state.changes,full);
  assert.equal(h.state.statusWatch,null);
  assert.equal(h.renders.at(-1),'complete');
});

test('a failed or obsolete initial scan discards the preview and cannot enable writes',async()=>{
  for(const switched of [true,false]){
    const h=opening();
    h.channel.onmessage(parent);
    if(switched){h.context.repoOpenGeneration++;h.state.repository={...repository};}
    h.calls[0].reject('changed'); await h.pending;
    h.channel.onmessage(batch);
    assert.equal(h.errors.length,switched?0:1);
    assert.equal(h.state.statusReady,false);
    assert.deepEqual(h.state.changes,[]);
    assert.equal(h.state.statusWatch,null);
    assert.ok(!h.renders.includes('Submodules 3/4'));
  }
});

test('preview drawer has no stage, stash, selection or commit controls and escapes file paths',()=>{
  const {listener,send}=subscription();
  send({...parent,changes:[{path:'<img>.c',status:'M',staged:true}]});
  const refs={};
  for(const key of ['changes','changesSummary','drawerScopeTitle','commitButton','selectionText'])refs[key]={};
  const nodes={};
  const ctx={state:{statusReady:false},refs,workingTreeSelection:{update(rows){assert.equal(rows.length,0);}},$:id=>nodes[id]??={}};
  vm.createContext(ctx);
  for(const name of ['esc','normalizeRepositoryRelativePath','changeDisplayState','renderStatusPreview']) vm.runInContext(source(name),ctx);
  ctx.renderStatusPreview(listener.current());
  assert.match(refs.changes.innerHTML,/&lt;img&gt;\.c/);
  assert.doesNotMatch(refs.changes.innerHTML,/<img|<input|<button|data-change-/);
  assert.equal(refs.commitButton.disabled,true);
  assert.equal(nodes['#stageAllButton'].disabled,true);
  assert.equal(nodes['#unstageAllButton'].disabled,true);
  assert.match(refs.changesSummary.textContent,/Preview/);
});

test('only an expired root navigation uses progress and it always closes the channel',async()=>{
  const target={owner:'/repo',repositoryPath:'/repo',generation:1,rootHead:'a',rootBranch:'main',expectedHead:{head_oid:'a',branch:'main'}};
  for(const kind of ['warm','expired','failed','post-fetch','child']){
    const events=[];
    const c=navigation.create({current:()=>true,
      invoke:async(command,args)=>{
        if(command==='navigation_status')return {fresh:kind==='warm',...target.expectedHead};
        events.push(args.statusPreview?'scan-progress':'scan');
        if(kind==='failed')throw Error('failed');
        return [];
      },preview:()=>({args:{statusPreview:{}},close:()=>events.push('closed')}),
      refreshed:()=>events.push('verified')});
    const p=c.ensure({...target,submodulePath:kind==='child'?'lib':''},{readStatus:kind==='post-fetch'});
    if(kind==='failed')await assert.rejects(p,/failed/); else await p;
    const expected=kind==='warm'?[]:kind==='failed'?['scan-progress','closed']:kind==='expired'?['scan-progress','closed','verified']:['scan','verified'];
    assert.deepEqual(events,expected);
  }
});


test('opening Working tree during an expired navigation check joins it even before the first event', async () => {
  const {listener, send} = subscription();
  const context = {state:{repository, statusReady:true, statusWatch:listener}, invoke() { assert.fail('unexpected second scan'); }};
  vm.createContext(context);
  vm.runInContext(source('refreshChangesLightweight'), context);
  assert.equal(listener.current(), null);
  await context.refreshChangesLightweight();
  send(parent);
  await context.refreshChangesLightweight();
  send({phase:'fallback'});
  await context.refreshChangesLightweight();
  listener.close();
  assert.equal(listener.pending(), false);
});

test('folder counts distinguish a partial preview from the final verified result', () => {
  const {listener, send} = subscription();
  const badge = {};
  const context = {state:{repository, currentPath:'lib', statusReady:false, changes:[], statusWatch:listener}, $:()=>badge};
  vm.createContext(context);
  vm.runInContext(source('updateFolderChangeCount'), context);
  send(parent);
  context.updateFolderChangeCount();
  assert.equal(badge.textContent, 'Folder changes · …');
  send(batch);
  context.updateFolderChangeCount();
  assert.equal(badge.textContent, 'Folder changes · 1+');
  listener.close();
  context.state.statusReady = true;
  context.state.changes = [...parent.changes, ...batch.changes];
  context.updateFolderChangeCount();
  assert.equal(badge.textContent, 'Folder changes · 1');
});
