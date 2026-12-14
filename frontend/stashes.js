(function(global) {
  const esc = value => String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  function describe(entry) {
    const match = /^(?:WIP on|On) (.*?):\s*(.*)$/.exec(entry.message || '');
    const branch = match?.[1] || '';
    const title = match ? match[2].replace(/^[a-f0-9]{7,40}\s+/i,'') : entry.message;
    return {branch, title:title || 'Saved changes', date: entry.timestamp ? new Date(entry.timestamp*1000).toLocaleString(undefined,{year:'numeric',month:'short',day:'2-digit',hour:'2-digit',minute:'2-digit'}) : ''};
  }
  function create({dialog,list,invoke,confirm,onMutation,onScope,onApplied,onError,notify}) {
    let context=null,generation=0,refreshToken=0,busy=false,refreshing=false;
    const expanded=new Set(), files=new Map();
    const node=s=>dialog.querySelector(s);
    function reportError(error) { const feedback=node('#stashesFeedback'); feedback.textContent=String(error); feedback.hidden=false; onError(error); }
    function clearError() { node('#stashesFeedback').hidden=true; node('#stashesFeedback').textContent=''; }
    function controls() {
      for(const button of dialog.querySelectorAll('button'))button.disabled=busy || refreshing;
      node('#stashesStatus').textContent=busy?'Working…':refreshing?'Refreshing…':`${context?.stashes.length || 0} saved stashes · kept until you choose Drop`;
    }
    function title() {
      node('#stashesTitle').textContent=`Stashes · ${context.repository_name}`;
      node('#stashesSubtitle').textContent=`${context.is_submodule?'Submodule':'Repository'} · ${context.current_branch || 'Detached HEAD'}`;
      node('#stashesPath').textContent=context.repository_path;node('#stashesPath').title=context.repository_path;
    }
    function render() {
      const stashes=context?.stashes || []; const mine=++generation;
      title();
      list.innerHTML=stashes.map(entry=>{
        const info=describe(entry),open=expanded.has(entry.id);
        return `<section class="stash-entry" data-stash-id="${esc(entry.id)}"><div class="stash-summary"><button type="button" class="stash-expand" data-stash-expand="${esc(entry.id)}" aria-expanded="${open}"><span class="stash-chevron" aria-hidden="true">${open?'▾':'▸'}</span><span class="stash-heading"><strong title="${esc(info.title)}">${esc(info.title)}</strong><small><span>stash@{${entry.index}}</span>${info.branch?`<span title="${esc(info.branch)}">${esc(info.branch)}</span>`:''}<time>${esc(info.date)}</time><span data-stash-count></span></small></span></button><button type="button" data-stash-apply="${esc(entry.id)}" title="Apply saved changes with Git, preserving staged changes. Keep this stash.">Apply stash…</button><button type="button" class="stash-drop" data-stash-drop="${esc(entry.id)}" title="Permanently remove this saved stash; do not change working files">Drop…</button></div><div class="stash-content" ${open?'':'hidden'}><p class="stash-file-hint">Restore file copies a saved version into your working tree. Apply stash combines the saved changes with your current commit.</p><div data-stash-files><span class="stash-loading">Loading files…</span></div></div></section>`;
      }).join('') || '<div class="empty-change stash-empty"><strong>No saved stashes</strong><span>Use Stash changes in this repository to set work aside.</span></div>';
      controls();
      for(const entry of stashes)if(expanded.has(entry.id))load(entry,mine);
    }
    function section(id){return [...list.querySelectorAll('[data-stash-id]')].find(row=>row.dataset.stashId===id);}
    async function load(entry,mine=generation) {
      const owner=context.repository_path;
      try {
        let saved=files.get(entry.id);
        if(!saved) saved=await invoke('stash_entry_details',{repositoryPath:owner,stashIndex:entry.index,stashId:entry.id});
        if(mine!==generation||owner!==context.repository_path||!dialog.open)return;
        files.set(entry.id,saved);
        const row=section(entry.id);if(!row)return;
        row.querySelector('[data-stash-count]').textContent=`${saved.length} files`;
        row.querySelector('[data-stash-files]').innerHTML=saved.map(file=>{
          const stageOnly=file.default_source==='index',badge=file.untracked?'Untracked':stageOnly?'Staged only':'';
          return `<div class="stash-file-item"><span class="stash-change" data-kind="${esc(file.status)}" title="${esc(file.status)} in the saved stash">${esc(file.status[0])}</span><code title="${esc(file.path)}">${esc(file.path)}</code>${badge?`<small class="stash-file-kind">${badge}</small>`:''}${file.has_staged_version&&!stageOnly?`<button type="button" class="stash-file-action" data-stash-file="${esc(file.path)}" data-source="index" title="Copy the separately saved staged version; leave the current index unchanged">Staged version…</button>`:''}<button type="button" class="stash-file-action" data-stash-file="${esc(file.path)}" data-source="${esc(file.default_source)}">${file.status==='Deleted'?'Restore deletion…':'Restore file…'}</button></div>`;
        }).join('') || '<p class="stash-file-hint">No changed files in this stash.</p>';
        controls();
      } catch(error) {
        if(mine!==generation||owner!==context?.repository_path||!dialog.open)return;
        const row=section(entry.id);if(row)row.querySelector('[data-stash-files]').innerHTML=`<p class="stash-load-error">${esc(String(error))} <button type="button" data-stash-retry="${esc(entry.id)}">Retry</button></p>`;
      }
    }
    async function refresh(internal=false) {
      if(!context||(busy&&!internal))return;
      const owner=context.repository_path,mine=++generation,request=++refreshToken;refreshing=true;controls();
      try {
        const data=await invoke('list_stashes',{repositoryPath:owner});
        if(mine!==generation||context.repository_path!==owner)return;
        context={...context,stashes:data.stashes,current_branch:data.current_branch};
        onScope?.(context);render();
      } catch(error) {if(context?.repository_path===owner)reportError(error);}
      finally {if(request===refreshToken&&context?.repository_path===owner){refreshing=false;controls();}}
    }
    async function act(kind,entry,file,source) {
      if(busy||refreshing)return;
      const scope={...context};clearError();busy=true;controls();let started=false,applied=false,conflicts=false;
      try {
        const question=kind==='drop'?`Permanently delete stash@{${entry.index}} — ${describe(entry).title}?\nWorking files will not change. This saved copy cannot be recovered through the app.`
          :kind==='apply'?`Apply stash@{${entry.index}} to ${scope.repository_name}?\nGit combines its changes with the current commit and restores staging. The stash is kept. Current uncommitted work will not be overwritten.`
          :`${file.path}\n\n${file.status==='Deleted'?'Restore the saved deletion.':`Copy the saved ${source==='index'?'staged':'working-file'} version, replacing this file’s current committed version.`}\nCurrent uncommitted work is protected. The index is unchanged; the stash is kept.`;
        if(!await confirm(question,{title:kind==='drop'?'Drop stash':kind==='apply'?'Apply stash':'Restore saved file',danger:kind==='drop',okLabel:kind==='drop'?'Drop stash':kind==='apply'?'Apply stash':'Restore file'}))return;
        started=true;
        const args={repositoryPath:scope.repository_path,stashIndex:entry.index,stashId:entry.id};
        if(kind==='drop')await invoke('drop_stash',args);
        else if(kind==='apply'){conflicts=await invoke('apply_stash',args);applied=true;}
        else await invoke('restore_stash_paths',{...args,paths:[file.path],source});
        await onMutation(scope);
        notify(kind==='drop'?'Saved stash deleted.':kind==='apply'?(conflicts?'Stash kept. Resolve the conflicting files.':'Stash applied; saved copy kept.'):`${file.path} restored; stash kept.`);
      }catch(error){reportError(error);}
      finally {
        if(started&&context?.repository_path===scope.repository_path)await refresh(true);
        busy=false;controls();
      }
      if(applied){dialog.close();try { await onApplied?.(scope,conflicts); } catch(error) { reportError(error); }}
    }
    list.addEventListener('click',event=>{
      if(busy||refreshing)return;
      const button=event.target.closest('button');if(!button)return;
      const row=button.closest('[data-stash-id]');const entry=context?.stashes.find(s=>s.id===row?.dataset.stashId);if(!entry)return;
      if(button.hasAttribute('data-stash-expand')){
        expanded.has(entry.id)?expanded.delete(entry.id):expanded.add(entry.id);
        button.setAttribute('aria-expanded',expanded.has(entry.id));button.querySelector('.stash-chevron').textContent=expanded.has(entry.id)?'▾':'▸';
        row.querySelector('.stash-content').hidden=!expanded.has(entry.id);if(expanded.has(entry.id))load(entry);return;
      }
      if(button.hasAttribute('data-stash-retry')){load(entry);return;}
      if(button.hasAttribute('data-stash-apply')){act('apply',entry);return;}
      if(button.hasAttribute('data-stash-drop')){act('drop',entry);return;}
      const file=files.get(entry.id)?.find(f=>f.path===button.dataset.stashFile);if(file)act('restore',entry,file,button.dataset.source);
    });
    dialog.addEventListener('cancel',e=>{if(busy)e.preventDefault();});
    dialog.addEventListener('close',()=>{generation++;refreshToken++;refreshing=false;});
    node('#refreshStashes').addEventListener('click',()=>refresh());
    return {
      open(scope){if(busy)return;clearError();context=scope;generation++;refreshToken++;files.clear();expanded.clear();if(scope.stashes[0])expanded.add(scope.stashes[0].id);refreshing=false;if(!dialog.open)dialog.showModal();render();},
      refresh,
      context:()=>context,
    };
  }
  const api={create,describe};global.StashesView=api;if(typeof module!=='undefined'&&module.exports)module.exports=api;
})(typeof window!=='undefined'?window:globalThis);
