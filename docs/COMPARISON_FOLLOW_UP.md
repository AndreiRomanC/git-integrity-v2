# Comparison limits and follow up

Recorded on 2026-10-25 at the user's request. Keep these comparison limitations separate from the general application review. This is a follow-up list, not authorization to implement further changes.

## Completed scope

The three agreed steps are implemented: consistent author and Shared filters with scoped counts and explanations; a separate Introduced by author analysis; and consistent List and Drill-down filtering with a compact header and matching ancestor containers. Opening an item preserves the full endpoint comparison.

The initial 2026-10-25 checkpoint passed 723 frontend tests and 472 Rust tests, with 5 Rust tests ignored. The frontend layout was inspected at widths from 800 to 1440 pixels. The changes still require a packaged build and validation on the company Windows workstation and real repository.

### Attribution clarification — 2026-10-26

Folder/gitlink conversions now keep structural evidence without counting their imported/removed descendants as individual file touches or Shared contributors. The root remains an atomic structural change; separate file edits still qualify. All differences retains structural explanations and Introduced by retains the conversion items. Detecting edits made inside the conversion commit itself remains inconclusive, not a claim that none occurred.

Surviving-contribution analysis now requires an explicit choice for the active author/comparison. Changing filter, author, folder or endpoints resets it; rerendering the same view does not. Evidence carries event kind, comparison side and the actual repository, including parent-pointer events. View change uses submodule details for pointer/conversion events rather than the child file viewer. Expanded-evidence logs identify the active mode, exact endpoints and witness, paths, side and anonymous repository ID; they exclude file contents and author identities.

Validation: 739 frontend tests and 493 Rust tests passed, 5 Rust tests ignored. The full Rust suite required loopback permission for four existing publish tests. New fixtures cover both conversion directions, later edits, distinct authors, reversed/divergent evidence and a 1,500-file conversion. Browser checks used the real frontend with synthetic data at 1440 and 1000 pixels; the filter toolbar remained 41 px tall across All/Introduced/Touched at 1440 px. No application release build or real company-repository validation was performed.

### Earlier checkpoint: visible controls and split conversions — 2026-11-27

The existing selector now says **Changed by** and **Integrated by**. The former means additions, edits and deletions recorded in non-merge commits; the latter also includes first-parent merge changes and recorded submodule integration. **Surviving only** is visible beside a selected Changed by author, outside Details, with a distinct active state. Its existing opt-in and context-reset rules remain. Evidence shows the action in the witness commit separately from the row's endpoint status; the full comparison still opens unchanged.

A reproduced gitlink → absent → folder import previously qualified as personal content. For conversions visible between compared snapshots, folder creation/removal across the gap now carries `unproven-structural-change` evidence. All/Integrated retain it, personal/Shared filters do not count it, and survival tracing cannot turn it into proof. Ordinary later edits still qualify, including the contextual trace for repetitive text. View change opens the structural root and exact witness pair in the existing details panel.

This safeguard is bounded to endpoint-visible conversions. Copies, squash commits, and structural round trips not visible at the endpoints remain limitations; Git metadata is not proof that someone typed a change. No new network request, recursive submodule history scan, or background analysis was added.

Validation: 88 focused frontend tests passed, plus browser interaction checks at 1440×900 and 980×650 (visible keyboard-accessible checkbox, complete endpoint diff, folder keyword intersection, integrated structural explanations, workspace disablement). All 70 focused Rust cases passed across runs: 69 in the suite and the existing 30.6 MB CDFX case separately. That stress case reached the unchanged 30-second per-analysis budget in the combined runs, then passed alone in both directions (40.43 seconds total). An isolated before/after core comparison on the same input returned the same path and witness, at 15.01/16.11 seconds respectively; these debug timings are not a performance improvement claim. Treat large-file budget sensitivity as an existing validation concern, not a resolved optimization. No Windows application test, release build or publication was performed.

### Mainline versus merged history — 2026-11-27

The user reported the same `45fecca0` witness for several disputed files (Modified, right history, 2026-10-01), confirmed content differences in View change, and requested removing Surviving only. No exact path/endpoints or the actual company commit object were available here. Do not report that commit's cause as confirmed.

The old Changed-by path population includes non-merge commits anywhere in the symmetric history, including original side-branch commits and earlier touches later overwritten. Ordinary merge commits themselves are skipped. Historical source checks at the October 11/25/26 checkpoints show this criterion was already present; November 27's stronger label did not introduce it. The October 26 reset of the optional survival preference is a possible difference in apparent behavior, not a confirmed explanation for this session.

The initial distinction used direct non-merge commits from both endpoints. The user then explicitly confirmed “strictly changes made on this branch”. The selector now offers **Branch commits by** (the LEFT version only) and **Commits + merges by**. Branch commits intersects existing `direct_paths` with non-structural evidence having `direct=true` and `side=left`; an ordinary touch on the right cannot make a structural import on the left qualify. The author menu, matching paths and View change evidence all use that same side. The right/reference branch is excluded, even for the same author. Swapping endpoints explicitly changes the analyzed branch. The checkout state and branch name do not silently change this directional scope.

The broader mode retains earlier side-branch author commits, merge integrations and parent-submodule updates. Shared retains its existing whole-history contributor semantics. Surviving only is removed, retained strict state is cleared, and the UI cannot start a line-survival scan. No extra toolbar control, Git read, background job or network request was added. The backend collectors are unchanged.

Important limitation: direct means a recorded non-merge commit on the mainline, **not proof of personally typed content**. A normal commit restoring another author's exact blob can be recorded as Modified under the restorer's author identity and still qualify. No commit blacklist, date heuristic, guessed manual authorship or substitution of the full endpoint diff was introduced.

Controlled audit (current production collection core, isolated offline Rust harness): real Git CLI merge excludes the integrator from another author's personal file changes but includes the merge in broad integration; a same-author side-branch witness has `direct=false`; ordinary import/restore commits record Added/Modified for copied foreign bytes; overwritten intermediate touches remain historical touches; merely inheriting a colleague's older version does not credit the unrelated local author, in either direction. A folder → gitlink → absent → folder round trip with folders at both endpoints still escapes the bounded structural classification; reproduced, not fixed or confirmed as the cause of `45fecca0`.

A scope invariant was checked across 144 forward/reversed/divergent endpoint and folder-scope combinations: integration always contains all recorded non-merge touches. The reported inverse was not reproduced. Logs now correlate the same history author index, direct/historical/integration populations and missing integration coverage, plus first-parent membership on expanded evidence. Missing metadata is reported as unknown rather than zero; diagnostics never union or hide inconsistent results.

Validation for this checkpoint: 95 focused frontend tests passed, including same-author left/right histories, swapped endpoints, exact evidence selection and mixed structural/content evidence across sides. The isolated Rust audit passed 12 tests (8 targeted scenarios, including the 144-case invariant, plus 4 existing contextual tests). Browser interaction checks passed at 1440×900 and 980×650 with no page errors or horizontal page overflow: one selector, no survival checkbox, folder/tag/state/search intersections, preserved complete endpoint diff, exact parent-to-witness View change, and submodule/workspace layouts. No Windows test, company-repository validation, application release build or publication was performed. These results do not establish the provenance of the real `45fecca0` commit.

## Remaining limitations

1. **No automatic recursive submodule attribution.** Parent comparisons treat submodule pointers as atomic items. Open the direct submodule comparison to analyze internal authors. Exact child comparisons opened from a committed parent comparison can carry the immediate parent integration context; arbitrary child comparisons cannot invent that context.
2. **Legacy strict attribution can be inconclusive (removed from the UI).** Binary or NUL-encoded content, ambiguous origins, edited renames, changing context and size/history limits may prevent proof of a surviving contribution. Inconclusive must not mean that the selected author made no contribution.
3. **Large histories can exceed analysis budgets.** The legacy surviving-contribution backend has a 30-second limit (not requested by the UI); introduction analysis has a 60-second limit, plus bounded history/evidence limits. Request failures must not apply partial results. Measure these cases on Windows before changing budgets or performance behavior.
4. **Unavailable history and some structural transitions prevent introduction analysis.** Missing objects, shallow history, mismatched parent context and unsupported folder/gitlink conversions across the parent interval produce an explicit incomplete/error result. No automatic fetch occurs. This is not a verdict of no authorship.
5. **Merge-resolution authorship is intentionally conservative.** Branch commits by and Shared files use non-merge commits, so edits made exclusively during merge resolution do not qualify through the merge author. Introduced by author describes first-parent integration changes, not proof of personally written content.
6. **Identity is based on recorded Git authors.** Different email identities may represent the same person and can count as separate contributors in Shared files. Mailmap, co-author and squash/copy attribution are not implemented.

## Next verification

Use the original real comparison that produced the 151-item discrepancy. Check the same population in List and Drill-down, including path/search/state scoping and included/excluded counts. Inspect dated witness commits for `VWAQ4_B1.CDFX`, `Master_target.tdxml`, unrelated imported files, and folder/submodule conversions. Validate reversed comparisons, missing history, and direct submodule comparisons. Record elapsed times and any budget failures on Windows.

Do not label these limits as newly reproduced defects, and do not assume passing synthetic tests proves attribution for the company repository. Keep the comparison header compact and avoid recursive background scans or additional filters without a separate decision.

Implementation reference: [Author filtering in comparisons](../README.md#author-filtering-in-comparisons).
