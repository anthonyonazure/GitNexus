# Known Issues — Incremental Indexing

Findings from validating Phase A-D against the GitNexus monorepo
(966 files, 23,986 nodes, 31,735 edges). Filed here rather than in
GitHub Issues because the upstream repo is the primary tracker; this
file captures branch-local findings that must be addressed (or
explicitly accepted) before upstream submission.

## 1. Back-to-back `--incremental --apply` crash (HIGH)

**Symptom.** Running `gitnexus analyze --incremental --apply` twice
in a row, where the second run's change set differs from the first,
crashes silently inside `deleteNodesForFile` on the first evicted
path. Process exits with code 1, no stack trace, no log line. The
crash is reproducible across runs.

**Reproduction.**
1. `gitnexus analyze --force` on a fresh repo (creates the index).
2. Edit one file, `gitnexus analyze --incremental --apply` — succeeds.
3. Edit another file (or the same one differently), repeat
   `gitnexus analyze --incremental --apply` — crashes silently.

A fresh `--force` rebuild between the two incrementals avoids the
crash.

**Hypothesis.** The lbug native module retains state from the
previous incremental's writer connection. When the new incremental's
`initLbug` opens, the connection is technically valid but the first
DETACH DELETE query against an FTS-indexed table tickles a
native-level fault. Likely related to:
- WAL replay at re-open after a previous incremental write
- FTS index state desync between writes
- A connection pool entry from the prior incremental that wasn't
  reclaimed cleanly

**Workaround.** Run `gitnexus analyze --force` after every
incremental until this is fixed, OR limit the workflow to one
incremental apply per index.

**Investigation TODOs.**
- Reproduce with `GITNEXUS_INCREMENTAL_DEBUG=1` and capture which
  query throws (the apply.ts try/catch should surface it but
  currently doesn't — the crash is below the JS layer).
- Try `closeLbug()` followed by an explicit `await` on the WAL
  flush before the next `initLbug`.
- Try opening lbug with the `READ_ONLY=false, READ_WRITE=true`
  flags explicitly on the second open.
- Strip FTS extension load-only re-load from the second open and
  see if the crash moves.
- File upstream once a minimal reproducer exists.

## 2. Phase C drift (~0.4% of edges) (LOW)

**Symptom.** After `gitnexus analyze --incremental --apply` with
Phase C reverse-import expansion, the resulting graph has measurably
fewer edges than a fresh `--force` rebuild on the same source state.
On the GitNexus monorepo: `-124 edges` (0.4%) and `+15 nodes` vs
ground truth.

**Cause.** Phase C re-parses 1-hop importers of changed files, so
their cross-file IMPORTS edges and direct CALLS edges get re-emitted.
But:
- Two-hop transitive callers (A → B → ChangedFile, where A doesn't
  import ChangedFile directly) are not in the expansion. CALLS edges
  from A into ChangedFile's symbols are lost when ChangedFile's
  nodes are DETACH-deleted, and not recreated.
- Some edges flow through the `cross-file` phase's binding
  propagator, which depends on global graph context not present in
  the scoped pipeline run.
- The +15 extra nodes likely come from MERGE upserts on Folder
  nodes that the scoped pipeline re-emits while the originals
  weren't fully evicted.

**Workaround.** Document and accept (already done in
`docs/incremental-indexing.md`). Run a periodic `analyze --force`
to flush drift.

**Fix paths (in order of effort).**
1. Bump default `reverseImportHops` to 2 — catches transitive
   importers, at the cost of larger change sets and likely more
   bailouts via `--incremental-threshold`.
2. Add a "Phase E" full graph re-resolution: load all File nodes
   from lbug, build a complete in-memory graph, run the cross-file
   phase, persist deltas. Heavy but correct.
3. Tighten the eviction step: query lbug for every node whose
   `filePath` matches a changed file (already done), AND for every
   edge that targets one of those nodes, log the source file paths,
   add those source files to the change set automatically.

## 3. Untracked-directory artifacts in change set (FIXED)

**Symptom (resolved).** Earlier runs surfaced `.claude/` and similar
untracked-directory entries in the change set, polluting the
re-parse list with paths that aren't files.

**Fix.** `parsePorcelainZ` now filters trailing-slash entries
(commit `5444ee6`).
