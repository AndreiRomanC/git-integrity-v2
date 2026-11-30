const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const vm=require('node:vm');
const ComparisonSession=require('../frontend/comparison-session.js');
const app=fs.readFileSync(require.resolve('../frontend/app.js'),'utf8');
function source(name){const start=app.indexOf(`function ${name}(`);assert.ok(start>=0,name);return app.slice(start,app.indexOf('\n}',start)+2);}
const sha=n=>String(n).repeat(40);
test('sessions stay separate by parent and submodule; the last view is reused without copying result rows',()=>{
 const store=ComparisonSession.createStore(3),a={rows:[1]},b={rows:[2]},c={rows:[3]};
 store.save('/parent','/parent',a);store.save('/parent','/parent/modules/child',b);store.save('/other','/other',c);
 assert.equal(store.get('/parent'),b);assert.equal(store.get('/parent','/parent'),a);assert.equal(store.get('/other'),c);
 assert.equal(store.get('/other','/parent/modules/child'),null);assert.equal(store.get('/parent','/parent').rows,a.rows);
 store.save('/third','/third',{});assert.equal(store.get('/parent','/parent'),null);
 store.save('D:\\Project','D:\\Project\\child',{windows:true});assert.equal(store.get('d:/project/','d:/project/child').windows,true);
});
test('drafts survive repaint but cannot leak across repository or applied-pair changes',()=>{
 const identity={},d=ComparisonSession.draft(null,identity,'main','origin/main');d.right='123abc';
 assert.equal(ComparisonSession.draft(d,identity,'main','origin/main'),d);
 assert.equal(ComparisonSession.draft(d,{},'main','origin/main').right,'origin/main');
 assert.equal(ComparisonSession.draft(d,identity,'main','other').right,'other');
});
test('copy always uses the resolved full commit and refuses drafts, loading and unknown revisions',()=>{
 const result={left_revision:sha('a'),right_revision:sha('b')};
 assert.equal(ComparisonSession.copyRevision(result,'right','origin/main','origin/main',false),sha('b'));
 assert.equal(ComparisonSession.copyRevision(result,'right','new','origin/main',false),'');
 assert.equal(ComparisonSession.copyRevision(result,'right','origin/main','origin/main',true),'');
 assert.equal(ComparisonSession.copyRevision({leftRevision:'abcd'},'left','abcd','abcd',false),'');
 assert.equal(ComparisonSession.copyRevision({leftRevision:sha('c')},'left','tag','tag',false),sha('c'));
});
function harness(){
 const state={view:'commander',repository:{path:'/parent'},comparisonContext:{owner:'/parent',repositoryPath:'/parent'},compareMode:'git',gitCompareMode:'refs',commanderPath:'src',commanderRows:[{name:'a'}],commanderComparisonResult:{left_revision:sha('a'),right_revision:sha('b')},branchCompareLeftRef:'main',branchCompareRightRef:'origin/main',branchCompareLeftRevision:sha('a'),branchCompareRightRevision:sha('b'),compareFlatMode:true,compareFlatFilter:'modified'};
 let folders={selected:['dem','farm'],active:['dem']};const calls=[],frames=[],messages=[];
 const input=value=>({value,validity:'',setCustomValidity(v){this.validity=v;},reportValidity(){calls.push('invalid');}});
 const refs={search:input('driver'),commanderRows:{scrollTop:123},subCompareRows:{scrollTop:321},branchCompareLeftRef:input('main'),branchCompareRightRef:input('origin/main')};
 const h={state,refs,ComparisonSession,comparisonSessions:ComparisonSession.createStore(),comparisonSessionFields:[],comparisonRepository:()=>({path:state.comparisonContext.repositoryPath}),comparisonFolderFilter:{snapshot:()=>folders,restore:v=>{folders=v;}},folderHistoryComparison:{snapshot:()=>null,restore(){},selection:()=>({left:'Working tree'})},ComparisonNavigation:{WORKTREE:'Working tree'},closeSubmoduleGraph(){state.submoduleGraph=null;},resetFooterForContextChange(){},render(){calls.push('render');},requestAnimationFrame:fn=>frames.push(fn),openCommanderDirectory:(...args)=>{calls.push(['git',...args]);return Promise.resolve();},openSubmoduleCompareDirectory:(...args)=>{calls.push(['sub',...args]);return Promise.resolve();},localDriveWorkspace:null,handleError:e=>{throw e;},status:m=>messages.push(m)};
 vm.createContext(h);
 const declaration=app.match(/const comparisonSessionFields = \[[\s\S]*?\];/)[0].replace('const comparisonSessionFields','comparisonSessionFields');
 vm.runInContext(declaration+'\n'+['comparisonDraft','rememberComparisonSession','resumeComparisonSession','applyGitComparisonInputs'].map(source).join('\n'),h);
 return {h,state,refs,calls,frames,folders:()=>folders};
}
test('returning from History restores results, scope, filters, scroll and unsubmitted SHA without a Git request',()=>{
 const {h,state,refs,calls,frames}=harness();const rows=state.commanderRows,result=state.commanderComparisonResult;
 h.comparisonDraft().right='wanted-sha';h.rememberComparisonSession();
 Object.assign(state,{view:'graph',commanderRows:[],commanderPath:'elsewhere',compareFlatMode:false,compareFlatFilter:'all'});refs.search.value='history search';refs.commanderRows.scrollTop=0;
 assert.equal(h.resumeComparisonSession(),true);frames.forEach(fn=>fn());
 assert.equal(state.commanderRows,rows);assert.equal(state.commanderComparisonResult,result);assert.equal(state.commanderPath,'src');assert.equal(state.compareFlatMode,true);assert.equal(state.compareFlatFilter,'modified');assert.equal(refs.search.value,'driver');assert.equal(refs.commanderRows.scrollTop,123);assert.equal(h.comparisonDraft().right,'wanted-sha');
 assert.deepEqual(calls,['render']);
});
test('another repository never receives the saved comparison and submodule History resumes its own scope',()=>{
 const {h,state,refs,calls}=harness();h.rememberComparisonSession();const parent=state.comparisonContext;
 Object.assign(state,{compareMode:'submodule',submoduleCompare:{repositoryPath:'/parent/child',leftRef:'tag-a',rightRef:'tag-b',leftRevision:sha('a'),rightRevision:sha('b'),rows:[]}});
 h.comparisonDraft(true).left='draft-child';h.rememberComparisonSession();
 state.view='graph';assert.equal(h.resumeComparisonSession('/parent'),true);assert.equal(state.compareMode,'git');assert.equal(state.comparisonContext,parent);
 state.view='graph';assert.equal(h.resumeComparisonSession('/parent/child'),true);assert.equal(state.compareMode,'submodule');assert.equal(h.comparisonDraft(true).left,'draft-child');
 state.view='graph';state.repository={path:'/unrelated'};assert.equal(h.resumeComparisonSession(),false);assert.equal(calls.filter(Array.isArray).length,0);
});
test('working files and interrupted comparisons refresh once when resumed',async()=>{
 for(const pending of [false,true]){
 const {h,state,calls,frames}=harness();state.gitCompareMode=pending?'refs':'workspace';state.commanderComparisonLoading=pending?{}:null;h.rememberComparisonSession();state.view='graph';h.resumeComparisonSession();await Promise.resolve();frames.forEach(fn=>fn());
 assert.equal(calls.filter(Array.isArray).length,1);assert.equal(calls.find(Array.isArray)[0],'git');assert.equal(state.commanderComparisonLoading,null);
 }
});
test('Compare validates both draft inputs and commits them only for an explicit comparison',()=>{
 const {h,state,refs,calls}=harness();refs.branchCompareRightRef.value='';h.applyGitComparisonInputs();assert.deepEqual(calls,['invalid']);assert.equal(state.branchCompareRightRef,'origin/main');
 refs.branchCompareRightRef.value=' '+sha('c')+' ';h.applyGitComparisonInputs();assert.equal(state.branchCompareRightRef,sha('c'));assert.equal(calls[1][0],'git');assert.equal(calls[1][2].refreshRefs,true);
});

test('identical submodule paths in different parent repositories cannot reuse comparison state', async()=>{
 for(const owner of ['/parent','/different']){
 const old={ownerRepositoryPath:owner,submodulePath:'modules/unit',leftRef:'old-left',rightRef:'old-right',rows:['old']};
 const state={repository:{path:'/parent'},comparisonContext:{owner:'/parent',submodulePath:'modules/unit'},submoduleCompare:old};
 const h={state,refs:{search:{value:''}},rememberComparisonSession(){},setCompareOrigin(){},normalizeRepositoryRelativePath:String,render(){},renderSubmoduleCompare(){},status(){},
   buildSubmoduleCompareOptions:()=>[],invoke:async()=>({}),openSubmoduleCompareDirectory:async()=>{},handleError:e=>{throw e;}};
 vm.createContext(h);vm.runInContext('async '+source('openSubmoduleCompareFromEntry'),h);
 await h.openSubmoduleCompareFromEntry({kind:'submodule',relative_path:'modules/unit',name:'unit'},{versionsData:{}});
 assert.equal(state.submoduleCompare===old,owner==='/parent');
 if(owner!=='/parent'){assert.equal(state.submoduleCompare.leftRef,'');assert.equal(state.submoduleCompare.rows.length,0);}
 }
});
