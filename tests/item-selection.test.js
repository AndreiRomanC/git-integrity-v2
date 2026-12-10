const test=require('node:test');const assert=require('node:assert/strict');
const ItemSelection=require('../frontend/item-selection.js');
const WorkingTreeSelection=require('../frontend/working-tree-selection.js');
test('item selection supports Ctrl/Cmd, ranges and scoped pruning',()=>{
 const s=ItemSelection.create(),visible=['a','b','c','d'];s.sync('root',visible);
 s.select('a',{},visible);s.select('c',{ctrlKey:true},visible);assert.deepEqual(s.values(),['a','c']);
 s.select('c',{metaKey:true},visible);assert.deepEqual(s.values(),['a']);
 s.select('b',{},visible);s.select('d',{shiftKey:true},visible);assert.deepEqual(s.values(),['b','c','d']);
 s.context('c',visible);assert.deepEqual(s.values(),['b','c','d']);s.context('a',visible);assert.deepEqual(s.values(),['a']);
 s.selectAll(visible);assert.deepEqual(s.values(),visible);s.select('a',{},visible);s.sync('root',['b','c']);assert.deepEqual(s.values(),[]);s.select('c',{},visible);s.sync('other',visible);assert.deepEqual(s.values(),[]);
});
function fixture(){
 const handlers={},nodes=new Map(),selection=ItemSelection.create(),menus=[],actions=[];
 const container={addEventListener:(name,fn)=>handlers[name]=fn,querySelectorAll:()=>[...nodes.values()]};
 let context={path:'/repo',head:'head',generation:1,scope:''},count=0;
 const controller=WorkingTreeSelection.create({selection,container,context:()=>context,menu:(_,items)=>menus.push(items),action:(...args)=>actions.push(args),summary:n=>count=n});
 const update=(rows,roots=[])=>{nodes.clear();rows.forEach(row=>nodes.set(row.path,{dataset:{changeComparePath:row.path},classList:{toggle(_,value){this.selected=value;}},setAttribute(){}}));controller.update(rows,new Set(roots));};
 const event=(path,extra={})=>({...extra,preventDefault(){},target:{closest:selector=>selector==='[data-change-compare-path]'?nodes.get(path):extra.input?{}:null}});
 return{update,select:(path,extra)=>handlers.click(event(path,extra)),right:path=>handlers.contextmenu(event(path)),menus,actions,nodes,context,selection,count:()=>count};
}
test('Working tree right-click acts on exactly the group and keeps staging checkboxes independent',()=>{
 const f=fixture();f.update([{path:'a',staged:false},{path:'b',staged:true},{path:'c',staged:true}]);
 f.select('a');f.select('b',{metaKey:true});f.select('c',{input:true});assert.equal(f.count(),2);f.right('b');
 const menu=f.menus.at(-1);assert.equal(new Set(menu.map(m=>m.id)).size,menu.length);
 menu.find(m=>m.label?.startsWith('Stage')).run();assert.deepEqual(f.actions.at(-1).slice(0,2),['stage',['a','b']]);
 menu.find(m=>m.label?.startsWith('Unstage')).run();assert.deepEqual(f.actions.at(-1).slice(0,2),['unstage',['b']]);
 f.right('c');assert.equal(f.count(),1);
});
test('Working tree stale menus cannot operate after repository/scope/status changes',()=>{
 const f=fixture();const rows=[{path:'a',staged:false}];f.update(rows);f.right('a');const old=f.menus.at(-1).find(m=>m.label?.startsWith('Stage'));
 f.context.scope='other';f.update(rows);old.run();assert.equal(f.actions.length,0);
 f.right('a');const previous=f.menus.at(-1).find(m=>m.label?.startsWith('Stage'));f.update([{path:'a',staged:true}]);previous.run();assert.equal(f.actions.length,0);
});
test('Working tree protects submodule folders from bulk deletion/restore',()=>{
 const f=fixture();f.update([{path:'module',staged:false}],['module']);f.right('module');
 for(const prefix of ['Delete','Restore'])assert.equal(f.menus[0].find(m=>m.label?.startsWith(prefix)).disabled,true);
});
