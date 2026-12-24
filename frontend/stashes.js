(function(global) {
  const activity = typeof module !== 'undefined' && module.exports ? require('./git-activity.js') : global.GitActivity;
  const esc = value => String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  function describe(entry) {
    const match = /^(?:WIP on|On) (.*?):\s*(.*)$/.exec(entry.message || '');
    const branch = entry.source_branch === undefined ? (match?.[1] || '') : (entry.source_branch || '');
    const title = match ? match[2].replace(/^[a-f0-9]{7,40}\s+/i,'') : entry.message;
    return {branch, title:title || 'Saved changes', date: entry.timestamp ? activity.displayDate(entry.timestamp, true) : ''};
  }
  function fileRow(file) {
    const stageOnly=file.default_source==='index';
    const badge=file.untracked?'Untracked':stageOnly?'Staged only':'';
    const action=(source,label)=>`<button type="button" class="stash-file-action" data-stash-file="${esc(file.path)}" data-source="${source}">${label}…</button>`;
    const match=label=>`<small class="stash-match">✓ ${label}</small>`;
    const alternate=file.has_staged_version&&!stageOnly
      ? file.staged_matches_worktree ? match('Matches staged version') : action('index',file.staged_status==='Deleted'?'Restore staged deletion':'Staged version')
      : '';
    const primary=file.matches_worktree ? match('Matches working tree')
      : action(file.default_source,file.status==='Deleted'?'Restore deletion':'Restore file');
    return `<div class="stash-file-item"><span class="stash-change" data-kind="${esc(file.status)}" title="${esc(file.status)} in the saved stash">${esc(file.status[0])}</span>
      <code title="${esc(file.path)}">${esc(file.path)}</code>${badge?`<small class="stash-file-kind">${badge}</small>`:''}${alternate}${primary}</div>`;
  }
  function create({dialog,list,invoke,confirm,onMutation,onScope,onApplied,onError,notify,loadCounts}) {
    let context=null,generation=0,refreshToken=0,busy=false,refreshing=false,all=false;
    const expanded=new Set(), files=new Map(), counts=new Map(), requests=new Map();
    const node=s=>dialog.querySelector(s);
    const branchButton=node('#stashesCurrent'), allButton=node('#stashesAll');
    const countLabel=n=>n===1?'1 file':`${n} files`;
    const onBranch=entry=>context.current_branch && (entry.source_branch===undefined ? describe(entry).branch : entry.source_branch)===context.current_branch;
    const key=entry=>`${entry.index}/${entry.id}`;
    function reportError(error) { const feedback=node('#stashesFeedback'); feedback.textContent=String(error); feedback.hidden=false; onError(error); }
    function clearError() { node('#stashesFeedback').hidden=true; node('#stashesFeedback').textContent=''; }
    function controls() {
      for(const button of dialog.querySelectorAll('button'))button.disabled=busy || refreshing;
      branchButton.disabled=busy||refreshing||!context?.current_branch;
      node('#stashesStatus').textContent=busy?'Working…':refreshing?'Refreshing…':'Restore and Apply keep the stash. Pop removes it after a successful apply.';
    }
    function title() {
      node('#stashesTitle').textContent=`Stashes · ${context.repository_name}`;
      node('#stashesSubtitle').textContent=`${context.is_submodule?'Submodule':'Repository'} · ${context.current_branch || 'Detached HEAD'}`;
      node('#stashesPath').textContent=context.repository_path;node('#stashesPath').title=context.repository_path;
    }
    function render() {
      const total=context.stashes, current=total.filter(onBranch);
      if(!context.current_branch)all=true;
      const stashes=all?total:current, mine=++generation;
      files.clear();requests.clear();title();
      branchButton.textContent=`Current branch · ${current.length}`;
      allButton.textContent=`All branches · ${total.length}`;
      branchButton.setAttribute('aria-pressed',String(!all));
      allButton.setAttribute('aria-pressed',String(all));
      list.innerHTML=stashes.map(entry=>{
        const info=describe(entry),open=expanded.has(key(entry)),count=counts.get(entry.id);
        return `<section class="stash-entry" data-stash-id="${esc(entry.id)}" data-stash-index="${entry.index}">
          <div class="stash-summary">
            <button type="button" class="stash-expand" data-stash-expand="${esc(entry.id)}" aria-expanded="${open}">
              <span class="stash-chevron" aria-hidden="true">${open?'▾':'▸'}</span>
              <span class="stash-heading"><strong title="${esc(info.title)}">${esc(info.title)}</strong>
                <small><span>stash@{${entry.index}}</span><span class="stash-origin" title="${esc(info.branch || 'No branch recorded')}">${esc(info.branch || 'Branch unknown')}</span>
                <time>${esc(info.date)}</time><span data-stash-count>${count==null?'':countLabel(count)}</span></small>
              </span>
            </button>
            <button type="button" data-stash-apply title="Apply saved changes and keep the stash">Apply…</button>
            <button type="button" data-stash-pop title="Apply changes and remove the stash only on success">Pop…</button>
            <button type="button" class="stash-drop" data-stash-drop title="Delete the stash without changing working files">Drop…</button>
          </div>
          <div class="stash-content" ${open?'':'hidden'}><p class="stash-file-hint">Restore copies one saved version into your working tree. Staging stays unchanged.</p>
            <div data-stash-files><span class="stash-loading">Checking files…</span></div>
          </div></section>`;
      }).join('') || (total.length
        ? '<div class="empty-change stash-empty"><strong>No stashes recorded on this branch</strong><span>Choose All branches to see other and unidentified stashes.</span></div>'
        : '<div class="empty-change stash-empty"><strong>No saved stashes</strong><span>Use Stash changes in this repository to set work aside.</span></div>');
      controls();
      for(const entry of stashes)if(expanded.has(key(entry)))load(entry,mine);
      const missing=stashes.filter(entry=>!expanded.has(key(entry))&&!counts.has(entry.id));
      if(loadCounts && missing.length) {
        loadCounts(context.repository_path,missing.map(e=>e.id)).then(result=>{
          if(mine!==generation||!dialog.open)return;
          for(const entry of missing) {
            const count=result[entry.id];
            if(!Number.isInteger(count))continue;
            counts.set(entry.id,count);
            const row=section(entry);
            if(row)row.querySelector('[data-stash-count]').textContent=countLabel(count);
          }
        }).catch(()=>{}); // A count is optional. Expansion reports file errors.
      }
    }
    const same=(row,entry)=>row?.dataset.stashId===entry.id && (row.dataset.stashIndex===undefined||Number(row.dataset.stashIndex)===entry.index);
    function section(entry){return [...list.querySelectorAll('[data-stash-id]')].find(row=>same(row,entry));}
    async function load(entry,mine=generation) {
      const owner=context.repository_path,id=key(entry),request=Symbol();
      requests.set(id,request);
      const active=()=>mine===generation&&owner===context.repository_path&&dialog.open&&requests.get(id)===request&&expanded.has(id);
      const row=section(entry);if(!row)return;
      const container=row.querySelector('[data-stash-files]');
      files.delete(id);
      container.innerHTML='<span class="stash-loading">Checking files…</span>';
      try {
        const saved=await invoke('stash_entry_details',{repositoryPath:owner,stashIndex:entry.index,stashId:entry.id});
        if(!active())return;
        files.set(id,saved);counts.set(entry.id,saved.length);
        row.querySelector('[data-stash-count]').textContent=countLabel(saved.length);
        container.innerHTML=saved.map(fileRow).join('') || '<p class="stash-file-hint">No changed files in this stash.</p>';
        controls();
      } catch(error) {
        if(active())container.innerHTML=`<p class="stash-load-error">${esc(String(error))} <button type="button" data-stash-retry>Retry</button></p>`;
      }
    }
    async function refresh(internal=false) {
      if(!context||(busy&&!internal))return;
      const owner=context.repository_path,mine=++generation,request=++refreshToken;refreshing=true;controls();
      try {
        const data=await invoke('list_stashes',{repositoryPath:owner});
        if(mine!==generation||context.repository_path!==owner)return;
        context={...context,stashes:data.stashes,current_branch:data.current_branch,target_id:data.target_id};
        onScope?.(context);render();
      } catch(error) {if(context?.repository_path===owner)reportError(error);}
      finally {if(request===refreshToken&&context?.repository_path===owner){refreshing=false;controls();}}
    }
    async function act(kind,entry,file,source) {
      if(busy||refreshing)return;
      const scope={...context};clearError();busy=true;controls();let started=false,applied=false,conflicts=false;
      try {
        const full=kind==='apply'||kind==='pop', pop=kind==='pop';
        const destination=`${scope.repository_name} · ${scope.current_branch||'Detached HEAD'}`;
        const origin=describe(entry).branch||'Branch unknown';
        const label={apply:'Apply stash',pop:'Pop stash',drop:'Drop stash',restore:'Restore file'}[kind];
        const deletion=file&&(source==='index'?file.staged_status:file.status)==='Deleted';
        const question=kind==='drop'?`Permanently delete stash@{${entry.index}} — ${describe(entry).title} (${origin})?\nWorking files will not change. This saved copy cannot be recovered through the app.`
          :full?`${pop?'Pop':'Apply'} stash@{${entry.index}} (${origin}) to ${destination}?\nGit combines the saved changes with the current commit and restores staging.\n${pop?'The stash will be removed only on success. Conflicts keep the saved copy.':'The stash will be kept.'}`
          :`${file.path}\nFrom stash@{${entry.index}} (${origin}) to ${destination}\n\n${deletion?'Restore the saved deletion.':`Copy the saved ${source==='index'?'staged':'working-file'} version into your working tree.`}\nLocal edits are protected. The index is unchanged and the stash is kept.`;
        if(!await confirm(question,{title:label,danger:kind==='drop'||pop,okLabel:label}))return;
        started=true;
        const args={repositoryPath:scope.repository_path,stashIndex:entry.index,stashId:entry.id};
        if(kind!=='drop')args.targetId=scope.target_id;
        if(kind==='drop')await invoke('drop_stash',args);
        else if(full){conflicts=await invoke(pop?'pop_stash':'apply_stash',args);applied=true;}
        else await invoke('restore_stash_paths',{...args,paths:[file.path],source});
        await onMutation(scope);
        notify(kind==='drop'?'Saved stash deleted.':full?(conflicts?'Stash kept. Resolve the conflicting files.':pop?'Stash applied and removed.':'Stash applied. Saved copy kept.'):`${file.path} restored. Stash kept.`,conflicts);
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
      const row=button.closest('[data-stash-id]');const entry=context?.stashes.find(s=>same(row,s));if(!entry)return;
      const id=key(entry);
      if(button.hasAttribute('data-stash-expand')){
        expanded.has(id)?expanded.delete(id):expanded.add(id);
        button.setAttribute('aria-expanded',expanded.has(id));button.querySelector('.stash-chevron').textContent=expanded.has(id)?'▾':'▸';
        row.querySelector('.stash-content').hidden=!expanded.has(id);if(expanded.has(id))load(entry);return;
      }
      if(button.hasAttribute('data-stash-retry')){load(entry);return;}
      if(button.hasAttribute('data-stash-apply')){act('apply',entry);return;}
      if(button.hasAttribute('data-stash-pop')){act('pop',entry);return;}
      if(button.hasAttribute('data-stash-drop')){act('drop',entry);return;}
      const file=files.get(id)?.find(f=>f.path===button.dataset.stashFile);if(file)act('restore',entry,file,button.dataset.source);
    });
    function filter(value) {
      if(busy||refreshing||all===value)return;
      all=value;render();list.scrollTop=0;
    }
    branchButton.addEventListener('click',()=>filter(false));
    allButton.addEventListener('click',()=>filter(true));
    dialog.addEventListener('cancel',e=>{if(busy)e.preventDefault();});
    dialog.addEventListener('close',()=>{generation++;refreshToken++;refreshing=false;});
    node('#refreshStashes').addEventListener('click',()=>refresh());
    return {
      open(scope){
        if(busy)return;
        clearError();context=scope;generation++;refreshToken++;counts.clear();expanded.clear();
        all=!scope.current_branch;
        const first=all?scope.stashes[0]:scope.stashes.find(onBranch);
        if(first)expanded.add(key(first));
        refreshing=false;if(!dialog.open)dialog.showModal();render();
      },
      refresh,
      context:()=>context,
    };
  }
  const api={create,describe};global.StashesView=api;if(typeof module!=='undefined'&&module.exports)module.exports=api;
})(typeof window!=='undefined'?window:globalThis);
