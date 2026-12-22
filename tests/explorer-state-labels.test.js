const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const app=fs.readFileSync(require('node:path').join(__dirname,'../frontend/app.js'),'utf8');
const SubmoduleStateModel=require('../frontend/submodule-state.js');
const context={SubmoduleStateModel,esc:v=>String(v).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;')};
vm.createContext(context);
for(const name of ['untrackedItemLabel','gitState','entryGitSummary'])vm.runInContext(app.match(new RegExp(`function ${name}\\([^]*?\\n}`))[0],context);
const file={kind:'file',tracked:true,status_known:true,status:'M',relative_path:'file.txt'};
test('file change type and staged marker remain independent, including a partial-stage edit',()=>{
 for(const code of ['M','A','D','R'])for(const staged of [false,true]){
  const html=context.gitState({...file,status:code,staged});assert.match(html,new RegExp(`primary-change[^>]*>${code}</b>`));
  assert.equal(html.includes('class="git-stage-label"'),staged);assert.match(html,staged?/Further edits may also remain unstaged/:/git-state/);
 }
 const html=context.gitState({...file,staged:true,stashed:true,unpushed:true});
 for(const token of ['>M</b>','>Stg</b>','data-status="stash"','>↑</b>','aria-label="Staged"','aria-label="Stash saved"','aria-label="Unpushed"'])assert.ok(html.includes(token),token);
});
test('unknown status, conflicts, folders and submodule versions never masquerade as compact modified files',()=>{
 assert.doesNotMatch(context.gitState({...file,status_known:false,staged:true}),/primary-change|git-stage-label/);
 assert.match(context.gitState({...file,status:'U'}),/>Conflict<|git-state conflict/);
 assert.match(context.gitState({...file,tracked:false,status:'??'}),/>\?<\/b>/);
 assert.doesNotMatch(context.gitState({...file,kind:'folder',status:'•'}),/primary-change/);
 for(const [code,label]of [['changes_inside','Local changes'],['on_origin_stage_project','Version changed'],['on_origin_commit_project','Version staged'],['local_commit_push_needed','Unpushed'],['project_commit_push_needed','Parent unpushed']]){
  const html=context.gitState({...file,kind:'submodule',submodule_initialized:true,submodule_state:code});assert.ok(html.includes(label));assert.doesNotMatch(html,/primary-change/);
 }
});
test('stash is a separate available state and absent status knowledge never claims clean',()=>{
 assert.match(context.gitState({...file,status:'',stashed:true}),/Stash saved/);
 assert.equal(context.entryGitSummary({...file,status:'',status_known:undefined}),'Tracked');
 assert.equal(context.entryGitSummary({...file,status:'',status_known:false}),'Loading Git status…');
});
test('folder badges keep local changes, outgoing commits and stash provenance distinct', () => {
  const html = context.gitState({ ...file, kind: 'folder', status: '•', unpushed: true, stashed: true,
    stash_hint: { index: 3, branch: 'test<fix>' } });
  assert.match(html, /aria-label="Local changes" title="Local changes: Uncommitted changes in this folder\.">M<\/b>/);
  assert.match(html, /aria-label="Unpushed commits"[^>]*>↑<\/b>/);
  assert.match(html, /aria-label="Stash saved"[^>]*stash@\{3\} · test&lt;fix>[^>]*><svg/);
  assert.doesNotMatch(html, />Local changes<|>Unpushed commits<|>Stash saved</);
});
test('tracked and pending status remain distinct, and sensitive warnings are spelled out', () => {
  assert.match(context.gitState({ ...file, status: '' }), /aria-label="Tracked"[^>]*>•</);
  const pending = context.gitState({ ...file, status_known: false, tracked: false });
  assert.match(pending, /not been checked yet[^>]*>…</);
  assert.doesNotMatch(pending, /aria-label="Tracked"|>\?</);
  const sub = code => context.gitState({ ...file, kind: 'submodule', submodule_state: code });
  assert.match(sub('on_origin_stage_project'), />Ref<\/b>/);
  assert.match(sub('on_origin_commit_project'), />Ref · Stg<\/b>/);
  assert.match(sub('local_commit_push_needed'), />↑<\/b>/);
  assert.match(sub('project_commit_push_needed'), />↑ Parent<\/b>/);
  for (const code of ['missing_checkout', 'metadata_missing', 'invalid_git_link', 'not_initialized', 'status_unknown']) {
    assert.ok(sub(code).includes('>' + SubmoduleStateModel.presentation(code).row + '</b>'));
  }
  assert.match(context.gitState({ ...file, status: 'U' }), />Conflict<\/b>/);
});
