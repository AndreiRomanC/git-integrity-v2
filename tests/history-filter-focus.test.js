const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const app=fs.readFileSync(require.resolve('../frontend/app.js'),'utf8');
const source=name=>{const start=app.indexOf(`function ${name}(`);assert.ok(start>=0,name);return app.slice(start,app.indexOf('\n}',start)+2);};
function harness({story=false,submodule=false,filter='branches',ids=['B'],visible=['A','B'],only=true}={}){
 const state={view:'graph',graphRefFilter:filter,graphOnlyRefMatches:only,selectedCommit:{id:ids.at(-1)},graphCommitSelection:{path:'/repo',isSubmodule:submodule,generation:1,ids},details:'keep details'};
 if(submodule)state.submoduleGraph={refFilter:filter,onlyRefMatches:only};
 let view={mode:story?'story':'full',refFilter:filter,onlyRefMatches:only},rows=new Map(visible.map(id=>[id,{old:true}]));const frames=[],scrolls=[];
 const h={state,refs:{search:{value:'needle'}},repoOpenGeneration:1,current:{path:'/repo',isSubmodule:submodule},commits:['A','B','C'].map(id=>({id})),
  activeRepositoryContext:()=>h.current,activeGraphData:()=>({commits:h.commits}),activeBranchStoryView:()=>view,
  activeGraphRefFilter:()=>state.submoduleGraph?.refFilter||state.graphRefFilter,
  setActiveGraphRefFilter:value=>{(state.submoduleGraph||state)[submodule?'refFilter':'graphRefFilter']=value;},
  setActiveGraphOnlyRefMatches:value=>{if(story)view.onlyRefMatches=value;else(state.submoduleGraph||state)[submodule?'onlyRefMatches':'graphOnlyRefMatches']=value;},
  graphCommitRow:id=>rows.get(id),requestAnimationFrame:fn=>frames.push(fn),
  renderGraph(){h.renders++;rows=new Map(h.commits.map(c=>[c.id,{scrollIntoView:options=>scrolls.push({id:c.id,options})}]));},renders:0,
  invoke:()=>assert.fail('Filter focus cannot request Git work')};
 vm.createContext(h);vm.runInContext(['graphCommitCompareAnchorMatches','selectedGraphCommitIds','renderGraphFollowingSelection','changeGraphRefFilter','toggleGraphSearchMatches'].map(source).join('\n'),h);
 return {h,state,view,frames,scrolls,flush:()=>frames.splice(0).forEach(fn=>fn()),replaceView:()=>{view={...view};},hide:id=>rows.delete(id)};
}
for(const story of [false,true])for(const submodule of [false,true])for(const filter of ['branches','releases']){
 test(`${story?'Story':'Full Graph'} ${submodule?'submodule':'parent'}: ${filter} → All centers the same selected commit`,()=>{
  const f=harness({story,submodule,filter}),selection=f.state.graphCommitSelection;
  f.h.changeGraphRefFilter('all');assert.equal(f.scrolls.length,0,'wait for new row layout');assert.equal(f.h.renders,1);
  assert.equal(story?f.view.refFilter:f.h.activeGraphRefFilter(),'all');assert.equal(story?f.view.onlyRefMatches:submodule?f.state.submoduleGraph.onlyRefMatches:f.state.graphOnlyRefMatches,false);
  f.flush();assert.deepEqual(f.scrolls.map(s=>s.id),['B']);assert.equal(f.scrolls[0].options.block,'center');assert.equal(f.scrolls[0].options.inline,'nearest');
  assert.equal(f.state.graphCommitSelection,selection);assert.equal(f.state.selectedCommit.id,'B');assert.equal(f.state.details,'keep details');
 });
}
test('multi-selection remains intact and follows the inspected selected commit, or the last retained selection',()=>{
 for(const focused of ['A','removed']){
 const f=harness({ids:['A','B']});f.state.selectedCommit={id:focused};f.h.changeGraphRefFilter('all');f.flush();
 assert.deepEqual(f.scrolls.map(s=>s.id),[focused==='A'?'A':'B']);assert.deepEqual(f.state.graphCommitSelection.ids,['A','B']);
 }
});
test('no selection, hidden selection, already All and other filter transitions do not cause a jump',()=>{
 for(const config of [{ids:[]},{visible:['A']},{filter:'all'}]){const f=harness(config);f.h.changeGraphRefFilter('all');f.flush();assert.deepEqual(f.scrolls,[]);}
 const f=harness();f.h.changeGraphRefFilter('releases');f.flush();assert.deepEqual(f.scrolls,[]);
});
test('a late focus request cannot jump after navigation, selection, scope or filter changes',()=>{
 for(const mutate of [
  f=>f.state.view='explorer',f=>f.state.graphCommitSelection={...f.state.graphCommitSelection},
  f=>f.h.current={path:'/other',isSubmodule:false},f=>f.h.repoOpenGeneration++,f=>f.h.commits=[],
  f=>f.replaceView(),f=>f.view.mode='story',f=>f.state.graphRefFilter='releases',f=>f.hide('B'),
 ]){const f=harness();f.h.changeGraphRefFilter('all');mutate(f);f.flush();assert.deepEqual(f.scrolls,[]);}
});
test('a same-context annotation repaint before the next frame still follows the replacement row',()=>{
 const f=harness({only:false});f.h.changeGraphRefFilter('all');f.h.renderGraph();f.flush();assert.deepEqual(f.scrolls.map(s=>s.id),['B']);
});

for (const submodule of [false,true]) test(`Show context centers the selected SHA after several Load older pages (submodule=${submodule})`,()=>{
 const f=harness({submodule,filter:'all',only:false,ids:['B'],visible:['A','B']});
 f.state.graphOnlySearchMatches=true;
 const selection=f.state.graphCommitSelection;
 const newer=Array.from({length:1500},(_,i)=>({id:String(i)}));
 f.h.commits=[...newer,...f.h.commits];
 f.h.toggleGraphSearchMatches();
 assert.equal(f.state.graphOnlySearchMatches,false);
 assert.equal(f.scrolls.length,0);
 f.h.renderGraph();f.flush();
 assert.deepEqual(f.scrolls.map(s=>s.id),['B']);
 assert.equal(f.scrolls[0].options.block,'center');
 assert.equal(f.state.graphCommitSelection,selection);
 assert.equal(f.h.refs.search.value,'needle');
 assert.equal(f.h.commits.length,1503);
});
test('Only matches does not jump, and a stale Show context cannot steal focus',()=>{
 for(const mutate of [f=>f.h.refs.search.value='other',f=>f.h.toggleGraphSearchMatches(),f=>f.h.repoOpenGeneration++,f=>f.state.view='explorer',f=>f.state.graphCommitSelection=null]){
  const f=harness();f.h.toggleGraphSearchMatches();f.flush();assert.deepEqual(f.scrolls,[]);
  f.h.toggleGraphSearchMatches();mutate(f);f.flush();assert.deepEqual(f.scrolls,[]);
 }
});
