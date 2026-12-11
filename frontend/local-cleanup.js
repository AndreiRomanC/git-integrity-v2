(function (global) {
  const esc = value => String(value || '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  function describeTracking(state) {
    const labels = {
      tracked:['Tracked','Listed in the Git index. Deleting it changes the working tree.'],
      untracked:['Untracked','This file is not listed in its repository’s Git index.'],
      'untracked-folder':['No tracked files','No files from this folder are listed in the enclosing repository’s index. Nested repositories can track their own files.'],
      repository:['Repository','This folder has its own Git repository. Files inside use that repository’s index.'],
      submodule:['Submodule','The parent repository records this folder as a submodule.'],
      unavailable:['Git unknown','Git tracking could not be established.'],
      'not-repository':['No Git','No enclosing Git repository was found.'],
      ignored:['Ignored','Excluded by this repository’s ignore rules.'],
      protected:['Git metadata','Protected Git metadata.'], conflict:['Conflict','Unmerged entries exist in the Git index.'],
    };
    const [text,title] = labels[state] || [state || 'Git unknown','Git tracking state']; return {text,title};
  }
  function create({invoke,confirm,notify,onMutation,document:doc=global.document}) {
    let dialog, generation=0, report=null, busy=false, loading=false, limit=200, query='';
    const selected=new Set();
    const matches=()=>report?.items.filter(item=>!query || `${item.path}\n${item.reason}`.toLowerCase().includes(query)) || [];
    function paint() {
      const count=selected.size, visible=matches();
      const remove=dialog.querySelector('[data-cleanup-delete]'); remove.disabled=busy || loading || !count;
      remove.textContent=`Move ${count || 'selected'} to Trash…`;
      const all=dialog.querySelector('[data-cleanup-all]'); all.disabled=busy || loading || !visible.length;
      all.checked=!!visible.length && visible.every(item=>selected.has(item.path)); all.indeterminate=!all.checked && count>0;
      dialog.querySelector('[data-cleanup-all-label]').textContent=`Select all ${visible.length ? visible.length.toLocaleString() : 'matches'}`;
      dialog.querySelector('[data-cleanup-clear]').disabled=busy || loading || !count;
      dialog.querySelector('[data-cleanup-search]').disabled=busy || loading;
      dialog.querySelector('[data-cleanup-rescan]').disabled=busy || loading;
      for(const node of dialog.querySelectorAll('[data-cleanup-path]'))node.disabled=busy || loading;
      const status=dialog.querySelector('[data-cleanup-status]');
      status.title='Includes submodules and nested working trees. Git metadata, symlinks, bare repositories and unreadable paths are skipped.';
      status.textContent=report ? `${visible.length} matches${query ? ` of ${report.items.length} suggestions` : ''} · ${count} selected · ${report.checked} items checked${report.skipped ? ` · ${report.skipped} skipped` : ''}${report.truncated ? ' · Partial scan: limit reached; scan a smaller folder' : ' · Scan complete'}` : loading ? 'Scanning this folder and its subfolders…' : 'Scan unavailable. Retry with Rescan.';
    }
    function rows() {
      const visible=matches();
      dialog.querySelector('[data-cleanup-list]').innerHTML=visible.slice(0,limit).map(item=>{
        const label=describeTracking(item.git_state);
        return `<label class="cleanup-row"><input type="checkbox" data-cleanup-path="${esc(item.path)}" ${selected.has(item.path)?'checked':''} ${busy?'disabled':''}><span><code title="${esc(item.path)}">${esc(item.path.slice(report.root.length).replace(/^[\\/]/,''))}</code><small>${esc(item.reason)}</small></span><b class="local-git-badge ${esc(item.git_state)}" title="${esc(label.title)}">${esc(label.text)}</b></label>`;
      }).join('') + (visible.length>limit?`<button type="button" data-cleanup-more>Show next ${Math.min(200,visible.length-limit)} · ${visible.length-limit} more</button>`:'') || '<p class="empty-state">No matching files found.</p>';
      paint();
    }
    async function scan(path) {
      const mine=++generation;selected.clear();report=null;limit=200;loading=true;
      dialog.querySelector('[data-cleanup-list]').innerHTML='';paint();
      try {
        const result=await invoke('scan_local_cleanup',{path,includeRepositories:true});
        if(generation!==mine||!dialog.open)return;
        report=result;loading=false;rows();
      } catch(error) {
        if(generation!==mine)return;loading=false;paint();dialog.querySelector('[data-cleanup-status]').textContent=String(error);notify(String(error),'error');
      }
    }
    function initialize() {
      if(dialog)return;
      dialog=doc.createElement('dialog');dialog.className='cleanup-dialog';
      dialog.innerHTML='<header><div><h2>Backups & generated files</h2><code data-cleanup-root></code></div><button type="button" data-cleanup-close aria-label="Close file review">×</button></header><p>Scans this folder and subfolders, including submodules. Names suggest possible leftovers; nothing is selected or deleted automatically.</p><div class="cleanup-toolbar"><input type="search" data-cleanup-search placeholder="Filter scanned files…" aria-label="Filter cleanup results" title="Filter by path or reason. Changing this filter clears the selection."><label><input type="checkbox" data-cleanup-all><span data-cleanup-all-label>Select all matches</span></label><button type="button" data-cleanup-clear>Clear</button><button type="button" data-cleanup-rescan>Rescan</button></div><div class="cleanup-list" data-cleanup-list></div><footer><span data-cleanup-status role="status"></span><button type="button" data-cleanup-delete disabled>Move selected to Trash…</button></footer>';
      doc.body.append(dialog);
      const close=()=>{if(busy)return;generation++;loading=false;dialog.close();};
      dialog.querySelector('[data-cleanup-close]').addEventListener('click',close);
      dialog.addEventListener('cancel',e=>{e.preventDefault();close();});
      dialog.querySelector('[data-cleanup-list]').addEventListener('click',e=>{if(!busy && e.target.closest('[data-cleanup-more]')){limit+=200;rows();}});
      dialog.querySelector('[data-cleanup-list]').addEventListener('change',e=>{
        if(busy||loading)return;
        const path=e.target.dataset.cleanupPath;if(!matches().some(item=>item.path===path))return;
        e.target.checked?selected.add(path):selected.delete(path);paint();
      });
      dialog.querySelector('[data-cleanup-all]').addEventListener('change',e=>{
        if(busy||loading)return;
        for(const item of matches())e.target.checked?selected.add(item.path):selected.delete(item.path);
        rows();
      });
      dialog.querySelector('[data-cleanup-clear]').addEventListener('click',()=>{if(busy||loading)return;selected.clear();rows();});
      dialog.querySelector('[data-cleanup-search]').addEventListener('input',e=>{
        if(busy||loading)return;query=e.target.value.trim().toLowerCase();selected.clear();limit=200;rows();
      });
      dialog.querySelector('[data-cleanup-rescan]').addEventListener('click',()=>{if(!busy&&!loading)scan(dialog.querySelector('[data-cleanup-root]').textContent);});
      dialog.querySelector('[data-cleanup-delete]').addEventListener('click',async()=>{
        const items=report?.items.filter(item=>selected.has(item.path))||[];if(!items.length||busy||loading)return;
        busy=true;paint();const mine=generation;
        try {
          const tracked=items.filter(item=>['tracked','conflict'].includes(item.git_state)).length;
          if(!await confirm(`${items.map(item=>item.path).slice(0,12).join('\n')}${items.length>12?'\n…':''}\n\nMove ${items.length} explicitly selected files to Trash / Recycle Bin?${tracked?`\n${tracked} are tracked by Git; their deletion will appear in Working tree.`:''}`,{title:'Delete reviewed files',danger:true,okLabel:`Move ${items.length} to Trash`}))return;
          if(generation!==mine)return;
          const result=await invoke('trash_local_items',{targets:items.map(({path,fingerprint})=>({path,fingerprint}))});
          const removed=new Set(result.removed);report.items=report.items.filter(item=>!removed.has(item.path));selected.clear();
          rows();notify(`${removed.size} files moved to Trash.${result.failed.length?` Stopped: ${result.failed.join(' · ')}`:''}`,result.failed.length?'error':'ready');
          if(removed.size)await onMutation(result.removed);
        } catch(error){notify(String(error),'error');}finally{busy=false;paint();}
      });
    }
    return { async open(path) {
      if(!path||busy)return;initialize();query='';dialog.querySelector('[data-cleanup-search]').value='';
      dialog.querySelector('[data-cleanup-root]').textContent=path;dialog.querySelector('[data-cleanup-root]').title=path;
      if(!dialog.open)dialog.showModal();await scan(path);
    } };
  }
  const api={create,describeTracking};global.LocalCleanup=api;
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
})(typeof window !== 'undefined'?window:globalThis);
