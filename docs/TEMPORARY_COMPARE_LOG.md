# Temporary comparison diagnostic log

`git-drilldown-compare.log` is automatically enabled in this investigation build.
Settings → Diagnostics shows its path; Open log folder opens the containing folder.
It is separate from `git-integrity-perf.log`. Both current and
`git-drilldown-compare.previous.log` may be useful after a reproduction.

The observer reads the comparison and attribution already loaded by the UI. It
never fetches history, opens another repository, changes filters or reads file
contents. It records Git Compare, Folder History, workspace/ref and submodule
comparison views when results are rendered. Pure disk-to-disk Folder Compare and
merge preview are not attribution views and are not captured by this observer.

Each `view` event records the exact commits, repository ID, relative folder,
author name/opaque identity, mode, text/type/folder filters, metadata availability
and counts. `item` events cover included and excluded loaded items, their kinds,
filter outcomes, and the selected author's existing witness commits (parent,
side, first-parent flag, merge/conversion kind). `end` completes the capture.
Match `session`, `comparison_id`, and `capture_id` when reviewing events. An
incomplete capture has no matching `end`; do not treat it as a complete report.

`author_eligible` is independent of other filters. `matches_all_filters` combines
them. `displayed` refers to an actual row: a matching descendant can be represented
by its container in Drill-down. `loaded-directory-only` is explicitly partial;
no extra leaf/history request is made just for logging. Missing evidence is unknown,
not proof that an author never changed a file. Witnesses are examples returned by
the existing backend, not an exhaustive audit of every commit.

Writes run off the native UI thread, with serialized IPC batches and browser
scheduler yields between 32 items. Duplicate renders are skipped; when the user
changes views faster than they can be logged, only the latest pending view per
channel is retained (`coalesced_views` records this). No repository activity
polling is started by log writes. Each capture is capped at 10,000 items and 12
witnesses per history source/item, with explicit truncation markers. Current log
is limited to about 10 MiB plus one previous file, using existing safe rotation.
The performance log records write failure; the comparison remains unaffected.

Names and relative file paths are included for diagnosis. Email addresses,
absolute repository paths, remote URLs, credentials, commit messages and file
contents are not copied. This is a local log; nothing is uploaded automatically.

Removal: disable `ComparisonDiagnostics.ENABLED` in
`frontend/comparison-diagnostics.js`, or remove that module, its two capture calls,
the `comparison_diagnostic_log` command and Settings path. No attribution logic or
comparison state depends on this diagnostic feature.
