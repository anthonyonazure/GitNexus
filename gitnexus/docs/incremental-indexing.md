# Incremental Indexing

GitNexus supports incremental updates to its knowledge graph so a routine `analyze` after a small commit doesn't re-do the full pipeline. This document describes how it works, what its correctness guarantees are, and what to do when those guarantees are not enough.

## TL;DR

```bash
gitnexus analyze --incremental --apply
```

After a previous `gitnexus analyze` has indexed the repo, this:

1. Computes the file diff since `meta.json`'s `lastCommit` (committed + working-tree).
2. Expands the diff by reverse-import closure (one hop) so the importers of changed files are re-parsed too.
3. Surgically deletes the affected files' nodes from LadybugDB.
4. Runs a **scoped** parse over the expanded set and bulk-inserts the new nodes/edges back.
5. Updates `meta.json` to the new `HEAD`.

When the heuristics decide the change set is too large or risky, `--incremental --apply` falls back to a full re-index automatically. You always end up with a current index.

## Phases

The implementation is split into four phases that each layer one capability on top of the previous:

| Phase | Flag(s) | Behaviour |
|---|---|---|
| **A** | `--incremental` | Detect the change set, persist a trace, run the **full** pipeline anyway. Pure instrumentation. |
| **B** | `--incremental --apply` | Surgically evict + re-parse only the changed files. Cross-file edges to changed files are stale until next full rebuild. |
| **C** | `--incremental --apply` (default) | Extend the change set by reverse-import closure so importers are re-parsed too — eliminates 1-hop staleness. |
| **D** | (always on) | Working-tree integration: uncommitted edits are part of the change set; directory-entry artefacts are filtered out. |

You don't pick a phase — the flags are additive and the runtime selects the highest-quality path it can.

## What gets re-parsed

Given a change set `C` (added/modified/renamed/deleted/uncommitted files) the runtime:

1. Loads `.gitnexus/import-map.json` (written during the last full rebuild).
2. Computes `expanded = C ∪ { f | f imports any file in C }` up to `--reverse-import-hops` (default 1).
3. If `|expanded|` exceeds `--incremental-threshold` (default 50), falls back to Phase B (no expansion) or — on a second over-budget check — full rebuild.
4. Calls `deleteNodesForFile` for every file in `expanded` *and* every deleted/renamed source.
5. Runs a scoped pipeline (scan-from-list → structure → markdown → cobol → parse → routes → tools → orm).
6. Bulk-inserts new nodes via `MERGE` and edges via per-row `MATCH-CREATE`.

## What does NOT run incrementally

These pipeline phases still operate globally and are skipped by `--apply`:

- `crossFile` / `scopeResolution` (binding propagation across files)
- `mro` (Python method-resolution-order)
- `communities` (cluster detection)
- `processes` (entry-point traversal)

The communities/processes counts in `meta.json` are stale until the next full rebuild. `query` and `impact` MCP tools that depend on them surface that staleness via the existing `git-staleness` channel.

## Bailouts

The change detector forces a **full rebuild** (no apply) when:

- There is no prior index (`meta.json` missing or empty).
- The previous indexed commit is not reachable from the current `HEAD` (force-push, branch swap).
- Any file whose changes invalidate global resolution is in the diff: `tsconfig.json`, `package.json`, `package-lock.json`, `go.mod`, `Cargo.toml`, `pyproject.toml`, `composer.json`, `pom.xml`, `build.gradle*`, `setup.py`, `.gitnexusignore`, `.gitignore`, `.csproj`/`.fsproj`/`.sln`, lock files.
- The change set exceeds `--incremental-threshold` (default 50).
- Any git invocation fails.

## Files written

A successful incremental update writes:

- `.gitnexus/incremental-trace.json` — diff details and verdict for the most recent run. Useful for debugging and CI scripting.
- `.gitnexus/import-map.json` — reverse-import index, refreshed after every full rebuild.
- `.gitnexus/meta.json` — updated `lastCommit`, `indexedAt`, and per-table stats.

The trace JSON shape:

```json
{
  "phase": "A" | "B" | "C" | "D",
  "writtenAt": "2026-05-07T...",
  "fromCommit": "abc...",
  "toCommit": "def...",
  "changes": [{ "path": "...", "kind": "modified", "uncommitted": false }, ...],
  "decision": { "eligible": true, "reason": "small-diff", "changedCount": 3 }
}
```

## When to force a full rebuild

Run `gitnexus analyze --force` when:

- You changed a config file the bailout list missed (please file an issue).
- You want the communities/processes counts refreshed.
- You suspect `--apply` introduced drift — for instance, a deeply transitive import chain wasn't covered by 1-hop expansion.

`--force` always wins over `--incremental --apply` in the same invocation.

## Limitations and future work

- **Cross-file expansion is 1-hop by default.** Two-hop transitive importers are stale until the next full rebuild. Bump with a future `--reverse-import-hops` flag.
- **Communities and processes are global.** A future Phase E could re-run them on the merged graph after each apply.
- **Cobol/markdown/route extractors run unchanged.** They are file-local so they are correct, but they don't yet emit incremental progress signals back to the CLI bar.
- **Embedding incrementality is unchanged.** It already keys by per-node SHA1 and is independent of this work.
