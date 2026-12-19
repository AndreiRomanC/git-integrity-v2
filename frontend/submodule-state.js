(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.SubmoduleStateModel = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const states = {
    changes_inside: {
      row: 'Local changes',
      short: 'Local changes',
      detail: 'Uncommitted changes in this submodule. Commit them in the submodule first.',
      tone: 'changed', actionable: true,
    },
    local_commit_push_needed: {
      row: 'Unpushed',
      short: 'Unpushed',
      detail: 'The submodule commit exists locally but is not on origin yet. Push the submodule before recording it in the project.',
      tone: 'unpushed', actionable: true,
    },
    sync_needed: {
      row: 'Sync needed',
      short: 'Sync needed',
      detail: 'The local branch is behind or diverged from origin. Fetch and integrate the remote changes before pushing.',
      tone: 'changed', actionable: true,
    },
    detached_choose_branch: {
      row: 'Detached HEAD',
      short: 'Detached HEAD',
      detail: 'This local commit is not known on origin and HEAD is detached. Switch to or create a branch before pushing.',
      tone: 'changed', actionable: true,
    },
    origin_missing: {
      row: 'No origin',
      short: 'No origin',
      detail: 'This submodule has no origin remote. Configure its own repository remote before trying to publish the commit.',
      tone: 'changed', actionable: true,
    },
    on_origin_stage_project: {
      row: 'Version changed',
      short: 'Version changed',
      detail: 'The submodule commit is already on origin. Stage the new submodule reference in the main project.',
      tone: 'new-version', actionable: true,
    },
    on_origin_commit_project: {
      row: 'Version staged',
      short: 'Version staged',
      detail: 'The new submodule reference is staged in the main project. Commit the main project to record it.',
      tone: 'new-version', actionable: true,
    },
    project_commit_push_needed: {
      row: 'Parent unpushed',
      short: 'Parent unpushed',
      detail: 'The submodule itself is already in sync. The main project has a local commit that records this submodule reference and that parent commit still needs to be pushed.',
      tone: 'unpushed', actionable: true,
    },
    unavailable: {
      row: 'Unavailable',
      short: 'Unavailable',
      detail: 'The submodule repository or its current commit could not be read.',
      tone: 'changed', actionable: true,
    },
    missing_checkout: {
      row: 'Missing checkout', short: 'Missing checkout', tone: 'changed', actionable: true,
      detail: 'Git data exists without a working checkout. Inspect before reconnecting.',
    },
    metadata_missing: {
      row: 'Git link missing', short: 'Git link missing', tone: 'changed', actionable: true,
      detail: 'Files are present. Initialization is blocked to protect them.',
    },
    invalid_git_link: {
      row: 'Invalid Git link', short: 'Invalid Git link', tone: 'changed', actionable: true,
      detail: 'The existing .git entry cannot be verified.',
    },
    not_initialized: {
      row: 'Not initialized',
      short: 'Not initialized',
      detail: 'The parent project records this submodule, but its working tree has not been checked out on this machine yet. Inspect available versions or initialize the empty folder.',
      tone: 'changed', actionable: true,
    },
    status_unknown: {
      row: 'Status unknown',
      short: 'Status unknown',
      detail: 'The relationship between the local commit and origin could not be determined from the known Git references.',
      tone: 'changed', actionable: true,
    },
    synced: { row: 'Tracked', short: 'Tracked', detail: 'The submodule, origin and main project reference are synchronized.', tone: '', actionable: false },
  };

  function presentation(code) { return states[code] || states.synced; }
  return { presentation };
});
