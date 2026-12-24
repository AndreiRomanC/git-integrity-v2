// Explanations for the suggestion list. No command execution or repository I/O.
// Only catalogue entries have known effects. Free-form shell input is never
// classified as safe based on its first word.
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined') module.exports = api;
  else root.ConsoleGuide = api;
})(globalThis, function () {
  'use strict';

  const common = {
    '--': 'End the options. Everything after this is a file or folder path.',
    '.': 'This directory and everything below it.',
    HEAD: 'The currently checked-out commit.',
    'HEAD~1': 'The first parent of the current commit.',
    'origin/main': 'The last locally known tip of main on origin.',
    'origin/main...HEAD': 'Commits unique to either origin/main or HEAD.',
    '@{upstream}..HEAD': 'From HEAD, exclude commits already reachable from its upstream.',
    'HEAD..@{upstream}': 'From the upstream, exclude commits already reachable from HEAD.',
    'HEAD...@{upstream}': 'Compare HEAD with its upstream, excluding their shared history.',
    origin: 'The remote named origin.',
    '"<path>"': 'Replace with a path relative to the selected directory.',
    '<commit>': 'Replace with a commit ID, branch or tag.',
    '<branch>': 'Replace with the name of the branch to integrate.',
    '<name>': 'Replace with the name to use.',
    '"<url>"': 'Replace with a repository URL or local path.',
    '"<patch>"': 'Replace with the path to the patch file.',
    '"<message>"': 'Replace the placeholder with your message. Keep the quotes around spaces.',
    '"<text>"': 'Replace with the text or regular expression to match.',
    '--short': 'Use two columns. The first is staged, the second is unstaged. ?? means untracked.',
    '--branch': 'Add the branch and its tracking status, if configured.',
    '--stat': 'Show a per-file summary and changed line counts.',
    '--name-status': 'List change codes and file names, including A, M and D.',
    '--name-only': 'Print file paths without the rest of each entry.',
    '--check': 'Report whitespace errors and conflict markers in added lines.',
    '--decorate': 'Print branch and tag labels next to commits.',
    '--oneline': 'Use a short commit ID and the subject on one line.',
    '--left-right': 'Separate commits unique to the left side from those unique to the right.',
    '--ff-only': 'Only advance the branch if no merge commit is needed.',
    '--dry-run': 'Preview the operation without applying it.',
    '--recursive': 'Also visit nested submodules.',
    '--abort': 'Cancel the operation in progress and try to restore the previous state.',
    '--continue': 'Resume after resolving conflicts and staging the result.',
    '--heads': 'Select branch references.',
    '--tags': 'Include tag references.',
    '-m': 'Supply the message in the next argument.',
  };

  // A flag may have different meanings in different commands, e.g. -u or --cached.
  const options = {
    status: {
      '-s': common['--short'], '-b': common['--branch'],
      '-sb': 'Combine -s for short codes and -b for branch tracking.',
      '--ignored': 'Also show ignored files.',
      '--untracked-files=all': 'List individual new files even inside untracked directories.',
      '-uall': 'Include every individual untracked file.',
      '--porcelain=v1': 'Use a stable two-column format with paths from the repository root.',
      '--ignore-submodules=none': 'Check submodules for local edits, new files and changed revisions.',
    },
    stash: {
      list: 'List entries from all branches, newest first.',
      show: 'Inspect an entry without restoring it. The default is stash@{0}.',
      '"stash@{1}"': 'Select the second newest entry. The newest is number 0.',
      '-p': 'Print the patch, including changed lines.',
      push: 'Create a stash and remove the saved changes from disk.',
      '-u': 'Save untracked files too. Ignored files stay on disk.',
      '--include-untracked': 'Include untracked files if the stash contains them.',
      apply: 'Restore changes while keeping the stash.',
      '--index': 'Try to restore the original staging state as well.',
      pop: 'Apply the entry and remove it only on success.',
      drop: 'Remove the chosen entry without applying it.',
    },
    diff: {
      '--staged': 'Compare the index with HEAD. This is what a normal commit would record.',
      '--cached': 'Same as --staged. Compare staged content with HEAD by default.',
      '--diff-filter=U': 'Show only unmerged paths.',
      '--submodule=log': 'List the commits between changed submodule revisions.',
      '--word-diff': 'Highlight changed words instead of whole lines.',
      '--ignore-space-at-eol': 'Ignore whitespace changes at line ends.',
      'origin/main...HEAD': 'Compare the common ancestor of origin/main and HEAD with HEAD.',
    },
    log: {
      '--graph': 'Draw commit-parent connections.',
      '--all': 'Start at every local ref, including remote-tracking branches.',
      '--first-parent': 'At each merge follow only its first parent.',
      '--merges': 'Keep only commits with at least two parents.',
      '--follow': 'Follow one file back across renames.',
      '--author="<name>"': 'Match author names or email addresses with a regular expression.',
      '--grep="<text>"': 'Match a regular expression in commit messages.',
      '--since="1 week ago"': 'Limit history to the past week.',
    },
    branch: {
      '-vv': 'Show commit subjects, upstream names and ahead/behind counts when available.',
      '-a': 'Include remote-tracking branches.', '-r': 'Only list remote-tracking branches.',
      '-m': 'Rename the current local branch.', '-d': 'Delete a branch if Git considers it merged.',
      '-D': 'Force deletion even for an unmerged local branch.',
      '--merged': 'Only list branch tips reachable from HEAD.',
      '--no-merged': 'Only list tips outside the history of HEAD.',
      '--contains': 'Keep branches that include the following commit.',
      '--show-current': 'Print the current branch name only.',
    },
    submodule: {
      status: 'Compare each checkout to the parent index. − means absent, + different, U conflicted.',
      '--cached': 'Use the submodule revisions recorded in the parent index.',
      summary: 'List commits between the recorded and checked-out submodule versions.',
      '--files': 'Use the index and the checked-out versions as endpoints.',
      foreach: 'Run the quoted command in each checked-out submodule.',
      '"git status --short --branch"': 'Inside each module, git status lists changes. --short uses codes and --branch adds tracking.',
      sync: 'Copy URLs from .gitmodules into the local configuration of initialized modules.',
      update: 'Update working directories using the revisions in the parent index.',
      '--init': 'Initialize missing module configuration before updating.',
    },
    fetch: {
      '--all': 'Fetch from all remotes configured for this operation.',
      '--prune': 'Remove obsolete remote-tracking refs.', '--tags': 'Download all remote tags too.',
    },
    pull: { '--rebase': 'Replay local commits over the fetched history. Commit IDs can change.' },
    push: {
      '-u': 'Set the successfully published branch as the upstream.',
      HEAD: 'Publish the current branch under the same name on the server.',
      '--force-with-lease': 'Permit a history rewrite only if the remote still matches the expected revision.',
      '--force': 'Allow remote history to be overwritten even if others have pushed commits.',
    },
    remote: {
      '-v': 'Include fetch and push URLs.', show: 'Ask the remote for branch and tracking details.',
      add: 'Register a remote in the local repository configuration.',
    },
    add: { '-A': 'Stage additions, edits and deletions across this repository.' },
    commit: {
      '-am': 'Combine -a for all tracked edits and deletions with -m for a message.',
      '--amend': 'Replace the tip commit using the index.', '--no-edit': 'Reuse the existing message.',
    },
    show: { '--no-patch': 'Omit the changed lines.' },
    switch: { '-': 'Use the previously checked-out branch.', '-c': 'Create a new branch and switch to it.' },
    checkout: { '-b': 'Create a local branch and switch to it.' },
    restore: {
      '--source=HEAD': 'Use the committed version as the source.',
      '--staged': 'Restore the index, using HEAD by default. Disk files stay intact unless --worktree is also set.',
      '--worktree': 'Replace files on disk. Unstaged edits can be lost.',
    },
    merge: { '--no-ff': 'Create a merge commit even when Git could fast-forward.' },
    reset: {
      '--soft': 'Move HEAD and the current branch while keeping the index and working files.',
      '--hard': 'Reset the index and tracked files too. Local edits can be lost.',
    },
    clean: {
      '-n': 'Preview only. Nothing is deleted.', '-nd': 'Combine -n for preview with -d to include directories.',
      '-ndX': 'Preview (-n) files and directories (-d) that are ignored by Git (-X).',
      '-fd': 'Force removal (-f) of untracked files and directories (-d).',
    },
    tag: {
      '--sort=-creatordate': 'Sort by creation date, newest first.',
      '-a': 'Create an annotated tag.', '-d': 'Delete a local tag.', '--points-at': 'Find tags attached to the next revision.',
    },
    'ls-files': {
      '--stage': 'Include file modes, object IDs and index stages.',
      '--others': 'Look for files outside the Git index.',
      '--exclude-standard': 'Use normal ignore rules, including .gitignore.',
      '--ignored': 'Keep only paths matched by an ignore rule.',
      '--directory': 'Collapse untracked directories to a single entry.',
      '--unmerged': 'Show the different index stages of conflicts.',
      '--modified': 'List tracked paths changed on disk.', '--deleted': 'List paths removed from disk.',
    },
    reflog: { '--date=local': 'Show entry times in your local time zone.' },
    'rev-parse': {
      '--show-toplevel': 'Print the absolute path of this checkout’s root.',
      '--show-superproject-working-tree': 'Print the outer project root, if this checkout is a submodule.',
      '--git-dir': 'Locate the metadata, even if .git is a pointer file.',
      '--abbrev-ref': 'Print the short reference name.',
    },
    clone: { '--recurse-submodules': 'Initialize and check out the registered submodules too.' },
    config: {
      '--get': 'Read a setting without writing it.', '--show-origin': 'Include the file or source supplying the value.',
      'user.name': 'The author name configured for commits.', 'user.email': 'The email configured for commits.',
      'core.autocrlf': 'How Git handles line endings at checkout and commit.',
    },
    describe: {
      '--tags': 'Consider lightweight tags too.', '--always': 'Use a short commit ID when no suitable tag exists.',
    },
    worktree: { list: 'Show linked checkout paths and their branches or detached commits.' },
    rm: { '--cached': 'Remove the path from the index but leave it on disk.' },
    apply: { '--check': 'Test the patch without applying it.' },
    'check-ignore': { '-v': 'Include the source file, line number and matching ignore pattern.' },
    'check-attr': { '-a': 'Show every attribute defined for the supplied path.' },
    'ls-tree': { '-r': 'Descend into subdirectories of the committed tree.' },
    'rev-list': { '--count': 'Print totals in place of individual commit IDs.' },
    shortlog: { '-sn': 'Combine -s for counts only with -n to rank by count.' },
    grep: { '-n': 'Show line numbers.', '-e': 'Treat the next argument as the search expression.' },
  };

  const verbs = {
    status: 'Inspect the index and working tree.', stash: 'Manage saved local edits.',
    diff: 'Compare file contents.', log: 'Walk the commit history.',
    branch: 'List or manage local branch names.', submodule: 'Inspect or manage the project’s nested repositories.',
    fetch: 'Download remote refs and objects.', pull: 'Fetch and integrate remote commits.',
    push: 'Publish refs and objects.', remote: 'Inspect or configure remote repositories.',
    add: 'Put file changes into the index.', commit: 'Record a snapshot from the index.',
    show: 'Inspect a Git object.', switch: 'Change the active branch.',
    checkout: 'Switch revisions or replace paths.', restore: 'Copy a version into the index or working tree.',
    merge: 'Integrate another line of history.', 'merge-base': 'Find shared ancestry.',
    rebase: 'Replay commits onto another base.', reset: 'Reset a branch, index or files to a revision.',
    clean: 'Target untracked files for removal.', tag: 'Inspect or manage named revisions.',
    'ls-files': 'Inspect paths in the index or working tree.', blame: 'Attribute lines to commits.',
    reflog: 'Read recent reference movements.', 'rev-parse': 'Resolve revisions or repository paths.',
    init: 'Set up repository metadata.', clone: 'Create a local copy of a repository.',
    config: 'Access Git settings.', describe: 'Name a commit relative to a tag.',
    worktree: 'Manage linked checkouts.', revert: 'Undo a change with a new commit.',
    bisect: 'Narrow down a regression.', 'cherry-pick': 'Replay selected commits.',
    archive: 'Export a tree.', rm: 'Stop tracking paths.', mv: 'Rename a tracked path.',
    'check-ignore': 'Check Git ignore rules.', 'check-attr': 'Look up file attributes.',
    'ls-tree': 'List committed paths.', 'rev-list': 'Traverse the commit graph.',
    'show-ref': 'List known references.', shortlog: 'Group commits by author.',
    grep: 'Search file contents.', 'ls-remote': 'Read server refs.',
    gc: 'Maintain local Git objects.', apply: 'Process a patch file.',
  };

  function impact(verb, args, row) {
    if (row.warning) return 'Caution';
    if (row.custom) return 'Review input';
    const first = args[0];
    if (verb === 'push') return first === '--dry-run' ? 'Remote preview' : 'Publishes';
    if (['fetch', 'pull', 'clone'].includes(verb)) return 'Network + local';
    if (verb === 'ls-remote' || (verb === 'remote' && first === 'show')) return 'Remote lookup';
    if (verb === 'stash') return ['list', 'show'].includes(first) ? 'Read only' : 'Local changes';
    if ((verb === 'submodule' && first === 'sync') || (verb === 'remote' && first === 'add')) return 'Local settings';
    if (verb === 'clean') return first?.startsWith('-n') ? 'Preview' : 'Caution';
    if (first === '--dry-run' || verb === 'apply' && first === '--check') return 'Preview';
    if ((verb === 'branch' && first === '-m') || (verb === 'tag' && first === '-a')) return 'Local refs';
    if ((verb === 'config' && !args.length) || verb === 'bisect') return 'Review input';
    if ((verb === 'restore' && first !== '--staged') || verb === 'rebase') return 'Caution';
    if (['add', 'commit', 'switch', 'checkout', 'restore', 'merge', 'reset', 'init', 'revert',
      'cherry-pick', 'rm', 'mv', 'gc', 'apply'].includes(verb)) return 'Local changes';
    if (['status', 'diff', 'log', 'branch', 'submodule', 'remote', 'show', 'merge-base', 'tag', 'ls-files', 'blame',
      'reflog', 'rev-parse', 'config', 'describe', 'worktree', 'check-ignore', 'check-attr', 'ls-tree', 'rev-list',
      'show-ref', 'shortlog', 'grep'].includes(verb)) return 'Read only';
    return 'Review input';
  }

  function scope(verb, args, target) {
    const repo = target.kind === 'submodule' ? 'Selected submodule' : 'Current repository';
    if (!target.path) return 'Open a repository to run a command.';
    if (args.includes('--') || args.includes('.') || ['ls-files', 'clean', 'ls-tree', 'grep'].includes(verb)) {
      return args.includes('"<path>"') ? 'The specified path, relative to this directory.' : 'Paths under this directory.';
    }
    if (verb === 'submodule') return repo + (args.includes('--recursive') ? ' and nested submodules.' : ' and its direct submodules.');
    if (verb === 'stash') return repo + ' · stashes are shared across its branches.';
    if (verb === 'log' && (args.includes('--all') || args.includes('--first-parent'))) return repo + ' · locally available history.';
    if (args.some(arg => arg.includes('@{upstream}') || arg.includes('origin/main'))) {
      return repo + ' · uses local tracking refs. Fetch first for the latest server state.';
    }
    if (verb === 'ls-remote' || verb === 'remote' && args[0] === 'show') return 'Contacts the named remote server.';
    if (['fetch', 'pull', 'push'].includes(verb)) return repo + ' and ' + (args.includes('--all') ? 'its configured remotes.' : args.includes('origin') ? 'origin.' : 'the configured remote.');
    if (verb === 'config') return 'Effective Git settings for this directory.';
    if (['clone', 'init'].includes(verb)) return 'The specified directory, relative to this location by default.';
    return target.kind === 'folder' ? 'Entire repository containing this directory.' : repo + '.';
  }

  function explain(row, target) {
    // Split only to display the command, keeping quoted example arguments together.
    const tokens = row.command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
    const [, verb, ...args] = tokens;
    const parts = [
      ['git', 'Run the installed Git command-line tool.'],
      [verb, verbs[verb] || 'Git subcommand.'],
    ];
    let paths = false;
    for (const arg of args) {
      let meaning = options[verb]?.[arg] ?? common[arg];
      if (paths && arg !== '.' && arg !== '"<path>"') meaning = 'A file or folder to match.';
      if (/^-\d+$/.test(arg) && !paths) meaning = 'Limit the output to ' + arg.slice(1) + (arg === '-1' ? ' entry.' : ' entries.');
      parts.push([arg, typeof meaning === 'string' ? meaning : 'Custom argument. Check its meaning before running.']);
      if (arg === '--') paths = true;
    }
    const effect = impact(verb, args, row);
    return {
      effect, path: target.path, parts,
      description: row.custom ? 'Custom input. Only recognized parts are explained below.' : row.description,
      scope: row.custom ? 'The arguments you enter can change which paths or refs are affected.' : scope(verb, args, target),
    };
  }
  return { explain };
});
