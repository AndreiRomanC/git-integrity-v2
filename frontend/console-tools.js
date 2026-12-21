// Display and completion only. This module has no access to the terminal runner.
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined') module.exports = api;
  else root.ConsoleTools = api;
})(globalThis, function () {
  'use strict';

  const categories = [
    ['context', 'For this selection', ['sub-inspect', 'sub-repair', 'sub-init', 'sub-compare', 'sub-version', 'sub-commit', 'sub-fetch', 'sub-pull', 'sub-push', 'sub-new-branch', 'sub-merge', 'file-edit', 'file-compare']],
    ['work', 'Local changes', ['commit', 'stash', 'pop']],
    ['sync', 'Remote sync', ['fetch', 'pull', 'push', 'fetchall', 'fetch-project']],
    ['modules', 'Submodules', ['check-submodules', 'init-update-submodules']],
    ['branches', 'Branches & merges', ['new-branch', 'merge', 'branch-start', 'conflicts']],
    ['navigate', 'Repository & views', ['open-repo', 'refresh', 'search', 'explorer', 'commander', 'graph', 'remotes']],
    ['personal', 'My actions', []],
    ['preset', 'Included presets', []],
    ['danger', 'Destructive actions', []],
  ];

  function groupActions(commands, query, context) {
    const groups = categories.map(([id, title]) => ({ id, title, items: [] }));
    const byId = new Map(groups.map(g => [g.id, g]));
    const q = query.trim().toLowerCase();
    for (const cmd of commands) {
      const category = categories.find(([, , ids]) => ids.includes(cmd.id));
      const group = byId.get(cmd.danger ? 'danger' : cmd.source || category?.[0] || 'navigate');
      const name = cmd.name.toLowerCase();
      const text = [name, cmd.description, cmd.keywords, group.title].join(' ').toLowerCase();
      if (q && !text.includes(q)) continue;
      const priority = cmd.id === 'open-repo' && context.includes('no-repo') ||
        cmd.id === 'conflicts' && cmd.tags.includes('relevant') ||
        cmd.id === 'branch-start' && context.includes('graph') ||
        cmd.id === 'commander' && context.includes('commander');
      const score = (q && name.includes(q) ? 10 : 0) + (priority ? 4 : 0);
      group.items.push({ cmd, score, order: category ? category[2].indexOf(cmd.id) : 0 });
    }
    for (const group of groups) {
      group.items.sort((a, b) => b.score - a.score || a.order - b.order);
      group.rank = group.items[0]?.score || 0;
    }
    return groups.filter(g => g.items.length).sort((a, b) =>
      Number(a.id === 'danger') - Number(b.id === 'danger') || b.rank - a.rank);
  }

  function isPreset(item, defaults) {
    return item.custom !== true && defaults.some(d => d.name === item.name &&
      JSON.stringify(d.commands) === JSON.stringify(item.commands));
  }

  // Keep the legacy shorthand for simple chains. Leave quoted shell expressions
  // intact so editing an existing action cannot split a literal "&&".
  function splitCommands(text) {
    return text.split(/\r?\n/).flatMap(line => /["'\\^]/.test(line) ? [line] : line.split('&&'))
      .map(command => command.trim()).filter(Boolean);
  }

  // The first row explains the base command. Further rows are complete examples
  // or option suffixes. A <field> is a prompt, never shell input.
  const help = {
    status: [
      'See staged, unstaged and untracked files before committing.',
      ['--short --branch', 'Show a compact file list and how far the branch is ahead or behind.'],
      ['--short', 'Show one line per file. The two columns describe the index and working tree.'],
      ['--branch', 'Include the branch and its tracking information.'],
      ['--ignored', 'Include ignored files to check why generated files are missing.'],
      ['--untracked-files=all', 'List individual files inside untracked directories.'],
      ['--ignore-submodules=none', 'Check for changed commits and local edits inside submodules.'],
      ['-- .', 'Limit the file list to this directory and its descendants.'],
      ['-s', 'Use short status codes.'], ['-b', 'Include branch information.'],
    ],
    stash: [
      'Save local changes to tracked files and put those files back at HEAD.',
      ['list', 'List saved changes across branches in this repository.'],
      ['show --stat', 'Summarize files in the latest stash without applying it.'],
      ['show -p', 'Read the patch in the latest stash.'],
      ['push -u', 'Save tracked and untracked changes, then remove them from the working tree.'],
      ['apply', 'Restore the latest stash and keep its entry.'],
      ['apply --index', 'Also try to restore what was staged. The stash is kept.'],
      ['pop', 'Restore the latest stash and remove its entry if successful.'],
      ['drop', 'Delete the latest stash without restoring its contents.', true],
    ],
    diff: [
      'Compare tracked files on disk with the index to see unstaged edits.',
      ['--staged', 'Review the exact changes staged for the next commit.'],
      ['HEAD', 'See staged and unstaged changes together against the current commit.'],
      ['HEAD~1 HEAD', 'Compare the current commit with its first parent.'],
      ['--stat', 'Summarize insertions and deletions by file.'],
      ['--name-status', 'List paths and change types without the patch.'],
      ['--submodule=log', 'Show commits between the two recorded submodule versions.'],
      ['-- .', 'Limit the comparison to this folder.'], ['-- <path>', 'Compare only a specific file or folder.'],
    ],
    log: [
      'Browse commits reachable from HEAD, including merged history.',
      ['--oneline', 'Show a short ID and subject for each commit.'],
      ['--oneline --graph --decorate --all', 'Draw the history of all refs with branch and tag labels.'],
      ['--oneline --decorate -10 -- .', 'Show the last ten commits affecting this directory.'],
      ['--first-parent', 'Follow the main line of history through merges.'],
      ['--merges', 'List only commits with multiple parents.'],
      ['--author=<name>', 'Filter commits by author.'], ['-- <path>', 'Find commits that affected one path.'],
      ['--graph', 'Draw branches and merges.'], ['-10', 'Limit output to ten commits.'],
    ],
    branch: [
      'List local branches and mark the current one.',
      ['-vv', 'Check upstream branches and ahead or behind counts.'], ['-a', 'Include remote-tracking branches.'],
      ['-r', 'List only remote-tracking branches.'], ['--merged', 'List branches already merged into HEAD.'],
      ['-m <name>', 'Rename the current local branch.'], ['-d <name>', 'Delete a merged local branch.'],
      ['-D <name>', 'Force-delete a local branch even if it is unmerged.', true],
    ],
    submodule: [
      'Show the checked-out commits of registered submodules.',
      ['status', 'Check submodule commits. A minus means uninitialized, a plus means a different commit.'],
      ['status --recursive', 'Include nested submodules when checking revisions.'],
      ['status --cached', 'See the revisions recorded in the parent index.'],
      ['foreach --recursive "git status --short --branch"', 'Inspect local changes in each checked-out submodule.'],
      ['sync --recursive', 'Copy configured URLs from .gitmodules into local Git configuration.'],
      ['update --init --recursive', 'Initialize missing modules and update checkouts to recorded commits. Existing checkouts can change.', true],
    ],
    fetch: ['Download remote history and update tracking refs without integrating it into this branch.',
      ['--all', 'Fetch all configured remotes.'], ['--prune', 'Also remove obsolete tracking refs.'], ['--tags', 'Fetch all remote tags too.']],
    pull: ['Fetch upstream changes and integrate them into the current branch.',
      ['--ff-only', 'Stop if the branch has diverged.'], ['--rebase', 'Replay local commits on top of upstream, rewriting their IDs.', true]],
    push: ['Publish local commits to the configured remote.',
      ['--dry-run', 'Check which refs would be published without updating them.'],
      ['-u origin HEAD', 'Push the current branch to origin and set its upstream.'],
      ['--force-with-lease', 'Can overwrite remote history if the remote ref matches the expected commit.', true],
      ['--force', 'Overwrite remote history, potentially losing other people’s commits.', true]],
    remote: ['List configured remotes.', ['-v', 'Show each remote’s fetch and push URLs.'], ['show origin', 'Query origin for branches and tracking details.'], ['add <name> <url>', 'Register another remote.']],
    add: ['Stage selected changes for the next commit.', ['-- <path>', 'Stage a specific file or folder.'], ['.', 'Stage changes under this folder.'], ['-A', 'Stage all changes in the repository, including deletions.'], ['--dry-run .', 'Preview what would be staged here.']],
    commit: ['Record staged changes. Supply a message to avoid opening an external editor.', ['-m "<message>"', 'Commit what is staged with this message.'], ['--dry-run', 'Preview the next commit.'], ['-am "<message>"', 'Also stage modifications and deletions of tracked files.'], ['--amend --no-edit', 'Replace the last commit with the staged version, retaining its message.', true]],
    show: ['Inspect a commit, including its message and changes.', ['HEAD', 'Inspect the current commit.'], ['--stat', 'Show file statistics instead of a patch.'], ['--name-status', 'List affected paths and change types.']],
    switch: ['Switch branches and update the working tree.', ['-', 'Return to the previous branch.'], ['-c <name>', 'Create a branch here and switch to it.']],
    checkout: ['Switch revisions or restore paths.', ['-b <name>', 'Create and switch to a local branch.'], ['-- <path>', 'Overwrite unstaged edits to a path using the index.', true]],
    restore: ['Restore files from the index or a commit. Local edits may be lost.', ['--staged -- <path>', 'Unstage this path while keeping local files.'], ['-- <path>', 'Discard unstaged edits to this path.', true], ['--source=HEAD -- <path>', 'Replace this file on disk with the committed version.', true]],
    merge: ['Integrate another branch into the current one.', ['--ff-only <branch>', 'Advance only if no merge commit is needed.'], ['--no-ff <branch>', 'Request a merge commit even when a fast-forward is possible.'], ['--abort', 'Try to cancel the current merge and restore its previous state.']],
    'merge-base': ['Find a common ancestor of two commits.', ['HEAD origin/main', 'Find the shared base of this branch and origin/main.']],
    rebase: ['Replay commits on a different base, rewriting history.', ['--abort', 'Cancel the current rebase.'], ['--continue', 'Resume after staging resolved conflicts.']],
    reset: ['Without options, unstage changes but keep working files.', ['HEAD -- <path>', 'Unstage one path and keep edits on disk.'], ['--soft HEAD~1', 'Move back one commit and keep the index intact.'], ['--hard HEAD', 'Discard staged and unstaged changes to tracked files.', true]],
    clean: ['Remove untracked files. Preview the list first.', ['-n', 'List files that would be deleted.'], ['-nd', 'Preview removal including untracked folders.'], ['-fd', 'Delete untracked files and folders from disk.', true]],
    tag: ['List local tags.', ['--sort=-creatordate', 'Show newest tags first.'], ['-a <name> -m "<message>"', 'Create an annotated tag.'], ['-d <name>', 'Delete a local tag.', true]],
    'ls-files': ['List tracked files.', ['--others --exclude-standard', 'Find untracked files that are not ignored.'], ['--unmerged', 'Show index entries for unresolved conflicts.']],
    blame: ['Find the last recorded change for each line.', ['-- <path>', 'Inspect the author and commit of each line in a file.']],
    reflog: ['See where HEAD pointed recently to find previous commits.'],
    'rev-parse': ['Resolve a reference or inspect repository paths.', ['HEAD', 'Print the complete current commit ID.'], ['--show-toplevel', 'Find the repository root.']],
    init: ['Initialize Git metadata in a directory.'],
    clone: ['Copy a remote repository to a new local directory.', ['--recurse-submodules <url>', 'Also populate registered submodules.']],
    config: ['Read or change Git settings.', ['--get user.name', 'Check the configured commit author.'], ['--get user.email', 'Check the configured commit email.']],
    describe: ['Describe the current commit relative to a tag.', ['--tags --always', 'Include lightweight tags and fall back to a commit ID.']],
    worktree: ['Manage additional working directories for this repository.', ['list', 'List paths, branches and commits of existing worktrees.']],
    revert: ['Create a commit that reverses a previous change.'],
    bisect: ['Find the commit that introduced a problem by testing revisions.'],
    'cherry-pick': ['Apply changes from selected commits to this branch.', ['--abort', 'Cancel the current cherry-pick sequence.']],
    archive: ['Package the files from a revision into an archive.'],
    rm: ['Remove paths from the index and usually from disk.', ['--cached -- <path>', 'Stop tracking a file but keep it on disk.']],
    mv: ['Move or rename tracked files and stage the change.'],
    gc: ['Clean up and optimize the local object database.'],
    apply: ['Apply a patch to local files.', ['--check <patch>', 'Check whether a patch applies without modifying files.']],
  };
  const names = Object.keys(help);
  // Do not turn newly documented shell commands (e.g. restore) into Git commands.
  const bare = names.filter(name => !['restore', 'merge-base', 'rev-parse'].includes(name));
  function suggestions(input) {
    const text = input.trimStart();
    const prefix = /^git(?:\s+|$)/i.test(text);
    const args = prefix ? text.replace(/^git\s*/i, '') : text;
    const sub = args.split(/\s/, 1)[0].toLowerCase();
    if (!prefix && (!sub || (args.includes(' ') && !bare.includes(sub)))) return [];
    if (!prefix && !bare.some(name => name.startsWith(sub))) return [];
    if (/[;&|<>\r\n]/.test(text)) return [];
    const matches = names.filter(name => name.startsWith(sub));
    if (args.length === sub.length && !names.includes(sub)) {
      return matches.map(name => ({ command: 'git ' + name, description: help[name][0] }));
    }
    if (!names.includes(sub)) return [];
    const base = 'git ' + sub;
    const [description, ...examples] = help[sub];
    const rest = args.slice(sub.length).trimStart();
    const exact = examples.find(([flag]) => flag === rest.trimEnd());
    const rows = [{ description: exact?.[1] || description, command: exact ? base + ' ' + exact[0] : base, current: true, warning: exact?.[2] }];
    // Complete partial options, retaining previous flags and their case. Never
    // rewrite an arbitrary path, quoted argument or shell pipeline.
    const options = rest.match(/^((?:-[\w-]+\s+)*)(-[\w-]*)?$/);
    for (const [flag, desc, warning] of examples) {
      let before = '';
      if (!flag.startsWith(rest)) {
        if (!options?.[1] || !flag.startsWith('-') || !flag.startsWith(options[2] || '') ||
            !['status', 'diff', 'log', 'fetch', 'show'].includes(sub)) continue;
        before = options[1];
        if (flag.split(' ').some(part => before.split(/\s+/).includes(part))) continue;
      }
      if (before + flag === rest.trimEnd()) continue;
      rows.push({ command: base + ' ' + before + flag, description: desc, warning });
    }
    return rows;
  }
  return { groupActions, isPreset, splitCommands, names, bare, suggestions };
});
