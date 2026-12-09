const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const app = fs.readFileSync(require('node:path').join(__dirname, '../frontend/app.js'), 'utf8');
function harness() {
  const active = {path:'/parent/module', currentBranch:'my-main', headOid:'a'.repeat(40), headDetached:false,
    branches:[{name:'my-main', remote:false, upstream:'company/main'}, {name:'other',remote:false,upstream:'origin/main'}]};
  const calls = [], confirmations = [], refresh = [];
  const c = {state: { repository: { path: '/parent' }, statusReady: true, view: 'graph' }, refs: {},
    navigationRefresh: require('../frontend/navigation-refresh').create({invoke() {throw Error('Unexpected Git read');}, current: () => true}),
    showCompletedActionRefreshFailure(message, error) { calls.push(['refresh-error',error]); },
    repoOpenGeneration:4, activeRepositoryContext:()=>active, status(){}, showOperationToast(){}, handleError(e){calls.push(['error',String(e)]);},
    customConfirm:async (...args)=>{confirmations.push(args);return true;},
    invoke:async (cmd,args)=>{calls.push([cmd,args]);return {branch:args.branch,upstream:args.upstream,revision:'b'.repeat(40)};},
    refreshCleanContext:async (owner,path)=>{refresh.push(path);return true;}};
  vm.createContext(c);
  for (const name of ['finishCleanNavigation','cleanUpstreamMenuItems','cleanBranchFromUpstream','restoreExactCheckpointFromGraphCommit']) vm.runInContext(app.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n}`))[0],c);
  return {c,active,calls,confirmations,refresh};
}
test('red action uses configured upstream, including differently named branch and remote', async () => {
  const {c,active,calls,confirmations,refresh} = harness();
  for (const ref of [{kind:'local_branch',name:'my-main'},{kind:'remote_branch',name:'company/main'}]) {
    const [item] = c.cleanUpstreamMenuItems(active,[ref]);
    assert.equal(item.danger,true); assert.match(item.label,/my-main from company\/main/);
    await item.run();
  }
  assert.equal(calls.length,2);
  assert.equal(calls[0][0],'clean_branch_from_upstream');
  assert.equal(calls[0][1].repositoryPath,'/parent/module');
  assert.equal(calls[0][1].branch,'my-main');
  assert.equal(calls[0][1].upstream,'company/main');
  assert.equal(calls[0][1].expectedHead,active.headOid);
  assert.equal(confirmations[0][1].danger,true);
  assert.match(confirmations[0][0],/No Push; nothing on the server is changed/);
  assert.match(confirmations[0][0],/local-only commits are removed/);
  assert.match(confirmations[0][0],/No backup or temporary copy is created/);
  assert.match(confirmations[0][0],/already deleted files are not restored/);
  assert.equal(refresh.length,2);
});
test('unrelated refs, detached HEAD and missing upstream never offer destructive reset', () => {
  const {c,active} = harness();
  assert.equal(c.cleanUpstreamMenuItems(active,[{kind:'remote_branch',name:'origin/main'}]).length,0);
  active.headDetached=true;
  assert.equal(c.cleanUpstreamMenuItems(active,[{kind:'local_branch',name:'my-main'}]).length,0);
  active.headDetached=false; active.branches[0].upstream=null;
  assert.equal(c.cleanUpstreamMenuItems(active,[{kind:'local_branch',name:'my-main'}]).length,0);
});
test('cancel or selection drift during confirmation cannot clean a different context', async () => {
  for (const change of ['cancel','generation','head','upstream','path']) {
    const {c,active,calls} = harness();
    const [item] = c.cleanUpstreamMenuItems(active,[{kind:'local_branch',name:'my-main'}]);
    c.customConfirm=async()=>{
      if(change==='generation') c.repoOpenGeneration++;
      if(change==='head') active.headOid='new';
      if(change==='upstream') active.branches[0].upstream='other/main';
      if(change==='path') active.path='/different';
      return change!=='cancel';
    };
    await item.run(); assert.equal(calls.length,0,change);
  }
});
test('partial failure refreshes current state and reports the original error', async () => {
  const {c,active,calls,refresh} = harness();
  c.invoke=async()=>{throw Error('Submodule update failed; detached workspace');};
  await c.cleanUpstreamMenuItems(active,[{kind:'local_branch',name:'my-main'}])[0].run();
  assert.equal(refresh.length,1); assert.match(calls[0][1],/Submodule update failed/);
});
test('index-lock failures preserve early/partial state guidance and never auto-retry', async () => {
  for (const message of [
    'Replace was not started. No fetch, cleanup or submodule deinitialization was performed. Git index is locked (index.lock).',
    'Checkout did not complete. Submodules may already be deinitialized; the workspace is incomplete. Git index is locked (index.lock).',
  ]) {
    const {c,active,calls,refresh} = harness();
    let attempts = 0, successToasts = 0;
    c.invoke=async()=>{attempts++; throw new Error(message);};
    c.showOperationToast=()=>successToasts++;
    await c.cleanUpstreamMenuItems(active,[{kind:'local_branch',name:'my-main'}])[0].run();
    assert.equal(attempts,1);
    assert.equal(refresh.length,1);
    assert.equal(successToasts,0);
    assert.equal(calls[0][1],`Error: ${message}`);
  }
});
test('new command is registered and uses the centralized mutation guard', () => {
  assert.match(app.split(']);')[0],/'clean_branch_from_upstream'/);
  const rust=fs.readFileSync(require('node:path').join(__dirname,'../src-tauri/src/lib.rs'),'utf8');
  assert.match(rust,/repository::branches::clean_branch_from_upstream/);
});
const tick = () => new Promise(resolve => setImmediate(resolve));
function gate() { let resolve, reject; const promise = new Promise((a,b) => {resolve=a; reject=b;}); return {promise,resolve,reject}; }
for (const fails of [false, true]) test(`Clean keeps navigation deferred through ${fails ? 'partial-failure recovery' : 'success refresh'}, then resumes`, async () => {
  const {c,active} = harness(), write = gate(), reload = gate();
  const target = {owner:'/parent',repositoryPath:'/parent',generation:4};
  let resumed = 0, selected = 0;
  c.invoke = () => write.promise;
  c.refreshCleanContext = () => reload.promise;
  c.state.view = 'explorer'; c.state.currentPath = 'modules/a'; c.state.selectedEntry = {relative_path:'modules/a'};
  c.refs.details = {displayedEntry:{relative_path:'modules/a',details_loading:true}};
  c.openDirectory = async (path,options) => { assert.equal(c.navigationRefresh.isUpdating('/parent'),false); assert.equal(path,'modules/a'); assert.equal(options.preserveSelection,true); resumed++; };
  c.selectEntry = async () => selected++;
  const p = c.cleanUpstreamMenuItems(active,[{kind:'local_branch',name:'my-main'}])[0].run(); await tick();
  assert.equal(c.navigationRefresh.isUpdating('/parent'),true);
  assert.deepEqual(await c.navigationRefresh.ensure(target),{deferred:true});
  // Browsing another folder/graph during Clean must not skip the final refresh.
  active.path = '/parent';
  if (fails) write.reject(new Error('submodule update failed'));
  else write.resolve({branch:'my-main',upstream:'company/main',revision:'abc12345'});
  await tick(); assert.equal(c.navigationRefresh.isUpdating('/parent'),true);
  assert.equal(resumed,0); reload.resolve(true); await p;
  assert.equal(c.navigationRefresh.isUpdating('/parent'),false);
  assert.equal(c.navigationRefresh.states().length,0); assert.equal(resumed,1); assert.equal(selected,1);
});
test('a failed post-Clean reload leaves write status unverified, without claiming external checkout', async () => {
  const {c,active} = harness();
  c.refreshCleanContext = async () => false;
  await c.cleanUpstreamMenuItems(active,[{kind:'local_branch',name:'my-main'}])[0].run();
  assert.equal(c.state.statusReady,false); assert.equal(c.navigationRefresh.isUpdating('/parent'),false);
});
test('clean checkout also refreshes partial failures before releasing navigation', async () => {
  const {c,active,calls,refresh} = harness();
  c.invoke = async () => { assert.equal(c.navigationRefresh.isUpdating('/parent'),true); throw Error('checkout interrupted'); };
  await c.restoreExactCheckpointFromGraphCommit('abc12345', 'local');
  assert.deepEqual(refresh,[active.path]); assert.match(calls[0][1],/checkout interrupted/);
  assert.equal(c.navigationRefresh.isUpdating('/parent'),false);
});

for (const childGraph of [false,true]) test(`post-Clean refresh preserves the parent project when child graph is ${childGraph ? 'still open' : 'closed'}`, async () => {
  const {c}=harness(), opened=[];
  c.state.submoduleGraph=childGraph ? {repository:{path:'/parent/module'},relativePath:'module',name:'module'} : null;
  c.refreshAfterGraphCommitAction=async path=>{opened.push(['graph',path]);return true;};
  c.loadRepository=async path=>{opened.push(['project',path]);return true;};
  vm.runInContext(app.match(/async function refreshCleanContext\([^]*?\n}/)[0],c);
  assert.equal(await c.refreshCleanContext('/parent','/parent/module'),true);
  assert.deepEqual(opened,childGraph ? [['graph','/parent/module']] : [['project','/parent']]);
});
