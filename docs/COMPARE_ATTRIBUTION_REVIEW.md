# Compare & Sync attribution review — 2026-11-30

The filter contract below incorporates the December 3 conversion correction. Earlier findings describe the November 30 review.

## Findings and decisions

The previous implementation already compared the selected endpoint trees and used
commit reachability, not dates, for history membership. Non-merge touches and
merge introductions were separate. A merge was not counted as a personal edit in
**Author changes**. The suspected date cutoff and automatic transfer of merge
ownership were **not confirmed** in the current code.

The review confirmed a limitation in merge explanations: the source lookup
usually exposed only the last recorded change to a path. That is not a list of
all relevant contributors, and intermediate mergers were not displayed. An
additional usability gap was the lack of a merge-only view within the existing
author dropdown.

The implementation preserves the user's earlier decisions: **Author changes**
means non-merge commits on the two endpoint mainlines; it does not mean proven
surviving line authorship. The removed survival checkbox has not been restored.
Calling this filter “Strict Authored Changes” would promise more than Git author
metadata and the existing file-level filter establish.

## Filter contract (updated 2026-12-03)

| Choice | Qualifying evidence | What opening a file shows |
|---|---|---|
| All differences | Different selected endpoint versions | Complete endpoint diff |
| Author changes | Selected author's ordinary commits on the endpoint first-parent histories, including submodule changes and conversion descendants | Complete endpoint diff; View change opens the qualifying commit against its parent |
| Author changes + merges | The same Author changes population plus their own merge results against first parent; standalone ordinary side-history commits do not qualify | Complete endpoint diff, with separate reasons for edits, merges and structural updates |
| Merges only | Only merge witnesses from the combined mode for the selected recorded author | Complete endpoint diff; ordinary commits and standalone pointer updates do not qualify |
| Files touched by multiple authors | At least two distinct recorded identities with non-merge touches in relevant history | Complete endpoint diff |

A file appears once in each result, even when it has several qualifying events.
Counts are items, not authored lines. The same file may legitimately qualify for
several authors. Folder, text and change-type filters still intersect this
population, in both tree and List. CSV exports the displayed List, including its
folder filters, and exports only the selected mode's evidence.

For a linear comparison, history is the reachable interval. For divergent
endpoints it is the union of each side's unique ancestry. Reversing the endpoints
keeps history membership while swapping sides. Identical endpoint items do not
appear in the committed changes list even if they changed temporarily.

A developer merging their own side-branch work appears in the combined/merge
view. That alone does not put the side-branch commit into the mainline-only view.
This intentionally preserves the previously requested branch-specific filter.

## New source explanation

Expanding a merge witness now adds one shared incoming-history traversal for that
path: all incoming parents minus the receiving first parent's reachable history.
This is equivalent in membership to `git rev-list M^2 [M^3 ...] --not M^1`.
The implementation uses the existing read-only git2 object queries; no new
checkout, fetch, index write or merge operation was introduced. Commit dates do
not restrict this traversal. Older original commits and intermediate merges
therefore remain visible when they are newly reachable through the merge.

The details separate:

- The merge's recorded author, plus author/commit dates and committer metadata.
- Distinct authors of non-merge changes to the path in incoming history.
- Intermediate merge events, without crediting their authors with imported edits.
- Recognized folder/submodule conversions, without claiming individual edits.
- The source snapshot's last path change, separately under Source versions. This
  can predate the newly imported history and is not added to comparison counts.

Contributor and merge examples retain real commit IDs and parent IDs. **View
change** opens that exact recorded commit against its first parent in the correct
repository. It does not replace the selected comparison endpoints. Parent
submodule pointers stay separate from internal submodule file authors.

These are Git-recorded path changes, not proof that every listed author's lines
survived. The UI explicitly says that the full file diff can include other work.
It does not call the last path author the sole original author of the file, or
present a set of intermediate merges as an inferred historical branch-name chain.

## Uncertainty and performance

Missing objects, shallow ancestry and analysis limits have distinct incomplete
states. Partial source evidence is labelled partial and does not alter filter
membership. Incomplete source responses are no longer retained indefinitely at
the same immutable SHA: reopening the evidence retries after an explicit fetch
or other local history repair. In-flight requests remain deduplicated; complete
results are cached within the comparison (up to 64 entries).

Source analysis runs only when evidence is expanded, on the existing backend
worker. It reads named tree entries and commit metadata, not file blobs, the
index or working-tree status. Parent snapshot lookups are shared within the
walk. The existing shared source-check limit remains 2 seconds / 2,048 reads;
reaching it is explicit, not a negative authorship result. Up to three examples
per author and 24 intermediate merge/conversion examples are displayed, with
additional counts. This display cap does not stop the history walk. Newly
reachable history is examined before the optional older snapshot-origin trace.

Switching between combined and merge-only filters uses the same loaded response;
no additional history request is made. No startup/background scan was added.

## Validation

- **90 Rust attribution tests passed**, including ten new cases. New coverage:
  old author dates versus committer dates; nested historical merges; multiple
  authors in one file; common/unrelated-history exclusion; repeated and octopus
  merges; own-change merges; combined/conflict results; missing/shallow history;
  explicit budget limits; distinct emails; bounded examples; gitlinks and direct
  folder/submodule conversion imports.
- Two of the new tests execute the installed **Git CLI merge** in disposable
  repositories: an actual automatic merge of edits to different parts of a file,
  and an actual conflict with a manually committed resolution. The full endpoint
  diff is preserved; imported edits and resolution-only files are not falsely
  attributed as ordinary commits by the merger. Incoming ancestry is also
  cross-checked against `git rev-list`.
- **152 focused frontend tests passed** across author filters, evidence, CSV,
  folder filtering, tree projection, sessions, navigation and submodule details.
  Six new frontend cases cover merge-only membership/evidence, existing-dropdown
  behavior and errors, multiple source authors/dates, original-commit navigation,
  CSV and retrying incomplete source results at unchanged SHAs.
- **8 browser cases** at 1440px and 1024px passed: All/mainline/combined/merge-only
  membership, stable toolbar height across modes, folder intersection, unchanged
  endpoint selection on opening a file, and matching tree containers. Source
  details were visually inspected with the production renderer and controlled
  metadata. Backend behavior was tested separately against real Git histories.
- Existing tests continue to cover intermediate overwritten edits, fully
  reverted endpoint files, reversed/divergent comparisons, scoped folders,
  submodule pointer provenance, parent/child repository separation and incomplete
  attribution. No Windows execution was performed during this review.

## Deliberate limitations

This is not a forensic line-ownership system. Ordinary commits can copy or
restore others' content. Squashes, rebases and cherry-picks follow recorded Git
author metadata; no patch-equivalence or content-copy detection was added.
Aliases with different emails are not silently merged by similar names; this
change does not add mailmap processing.

Merge resolution-only changes remain conservative: they may appear as merge
activity, but are not claimed as personal edits by the resolver. A result that
differs from all parents can also be an automatic combination. Remerge-diff was
not added: it would be a separate analysis, is limited to supported merge types,
and does not prove physical authorship. There is no per-line ownership overlay
or per-author added/deleted-line total. Renames retain the comparison's existing
path/delete-add semantics. Recognized direct conversions are separated; copied
content or structural transitions that cannot be established from the available
history are not claimed as verified original authorship.

## Git references used in the review

- [git-rev-list](https://git-scm.com/docs/git-rev-list): reachable ancestry and
  exclusion sets; old dates do not exclude newly reachable commits.
- [git-show](https://git-scm.com/docs/git-show): first-parent versus remerge diffs;
  remerge creates a temporary merge tree for supported two-parent merges.
