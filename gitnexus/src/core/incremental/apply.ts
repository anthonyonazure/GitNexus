/**
 * Incremental Apply — Phase B
 *
 * Orchestrates a per-file rebuild of the LadybugDB-backed knowledge
 * graph. Given a {@link ChangeSet} from {@link detectChanges}, the
 * applier:
 *
 *   1. Deletes existing nodes (and their relationships, via DETACH
 *      DELETE) for every changed/deleted/renamed file via
 *      `deleteNodesForFile`.
 *   2. Runs a scoped pipeline (`runPipelineForFiles`) over the
 *      added/modified/renamed files only.
 *   3. Bulk-inserts the resulting nodes and relationships back into the
 *      same DB without dropping the unchanged majority.
 *
 * Cross-file phases (imports, calls, heritage, communities, processes)
 * are intentionally skipped. The user-visible contract — that
 * `--incremental --apply` can leave cross-file edges to changed files
 * stale until the next full re-index — is documented in the analyze
 * help text and surfaced again here as a structured warning at the end
 * of every run.
 *
 * This module owns nothing about progress UX: callers pass an
 * `onProgress` callback and an `onLog` channel just like
 * `runFullAnalysis` does. The CLI wrapper handles the bar / pretty
 * output.
 */

import path from 'path';
import {
  initLbug,
  closeLbug,
  deleteNodesForFile,
  batchInsertNodesToLbug,
  batchInsertRelsToLbug,
  getLbugStats,
} from '../lbug/lbug-adapter.js';
import { runPipelineForFiles } from '../ingestion/pipeline.js';
import { getStoragePaths, saveMeta, loadMeta, registerRepo } from '../../storage/repo-manager.js';
import {
  getCurrentCommit,
  getRemoteUrl,
  getInferredRepoName,
  resolveRepoIdentityRoot,
} from '../../storage/git.js';
import type { ChangeSet, FileChange } from './change-detector.js';
import { loadImportMap, expandByReverseImports } from './import-map.js';
import type { GraphNode, GraphRelationship } from 'gitnexus-shared';

export interface ApplyOptions {
  registryName?: string;
  allowDuplicateName?: boolean;
  /**
   * Phase C: maximum reverse-import hops when expanding the change set
   * to importers of changed files. `1` (default) catches direct
   * importers and eliminates 1-hop cross-file staleness; `0` disables
   * expansion and reverts to Phase B behavior with the staleness
   * warning.
   */
  reverseImportHops?: number;
  /**
   * Phase C bailout: if reverse-import expansion grows the change set
   * past this limit, fall back to a full rebuild instead. Defaults to
   * the same threshold the change detector uses (50). Callers
   * propagate `--incremental-threshold` here so a single user-facing
   * knob governs both stages.
   */
  expansionThreshold?: number;
}

export interface ApplyCallbacks {
  onProgress: (phase: string, percent: number, message: string) => void;
  onLog?: (message: string) => void;
}

export interface ApplyResult {
  repoName: string;
  repoPath: string;
  filesProcessed: number;
  nodesDeleted: number;
  nodesInserted: number;
  relsInserted: number;
  relsSkipped: number;
  /**
   * Files for which `deleteNodesForFile` returned 0 — most often a file
   * that was added (no prior nodes) or a file under a `--skip-git`
   * subdir whose nodes are tracked under a different path prefix.
   * Surfaced for diagnostic logging only; not an error.
   */
  filesWithoutPriorNodes: string[];
  stats: { nodes: number; edges: number };
  staleness: {
    /**
     * The contract: cross-file edges TO any of these files may be stale
     * until the next full re-index runs. Surfaced so callers can warn
     * loudly and so trace consumers can grep for the affected paths.
     *
     * Empty when Phase C reverse-import expansion succeeded — the
     * importers of every changed file were re-parsed, so their edges
     * are fresh.
     */
    crossFileTargetsAffected: string[];
  };
  /**
   * Phase C metadata. `expansionApplied` is true when the import map
   * was loaded and the change set was extended by reverse-import
   * closure; `importersAdded` reports how many importer files joined
   * the re-parse set on top of the originally-changed files.
   */
  reverseImportExpansion: {
    expansionApplied: boolean;
    importersAdded: number;
    hops: number;
  };
}

const TO_REPARSE_KINDS: ReadonlySet<FileChange['kind']> = new Set([
  'added',
  'modified',
  'renamed',
]);

/**
 * Files that should be re-parsed (added, modified, renamed-to). Renamed
 * entries' `oldPath` is handled separately as a deletion — see
 * `pathsToDeleteFor`.
 */
function filesToReparse(changes: readonly FileChange[]): string[] {
  return changes
    .filter((c) => TO_REPARSE_KINDS.has(c.kind))
    .map((c) => c.path);
}

/**
 * Paths whose existing nodes must be evicted from the DB before the
 * scoped pipeline runs. Includes deleted files AND the source side of
 * renames (their nodes still live under the old path) AND modified
 * files (their nodes will be re-emitted by the scoped parse).
 */
function pathsToDeleteFor(changes: readonly FileChange[]): string[] {
  const set = new Set<string>();
  for (const c of changes) {
    if (c.kind === 'deleted' || c.kind === 'modified') set.add(c.path);
    if (c.kind === 'renamed') {
      if (c.oldPath) set.add(c.oldPath); // evict nodes registered under old name
      set.add(c.path); // and any partial nodes already under the new name
    }
    if (c.kind === 'added') set.add(c.path); // defensive: clear any stale node from a prior aborted run
  }
  return Array.from(set);
}

/**
 * Apply an incremental update to the LadybugDB index for `repoPath`.
 *
 * Preconditions checked by the caller (`runFullAnalysis`):
 *   - `changeSet.decision.eligible === true` (Phase A says it's safe)
 *   - the repo has a prior index (`existingMeta` is non-null)
 *   - the LadybugDB file exists on disk and is openable
 *
 * On any unexpected error this throws so the caller can fall back to a
 * full re-index. We never half-apply: if a step throws, callers must
 * treat the on-disk lbug as still consistent with the OLD `lastCommit`
 * and re-run with `--force` to get a clean rebuild.
 */
export async function applyIncrementalUpdate(
  repoPath: string,
  changeSet: ChangeSet,
  options: ApplyOptions,
  callbacks: ApplyCallbacks,
): Promise<ApplyResult> {
  const log = (msg: string) => callbacks.onLog?.(msg);
  const progress = callbacks.onProgress;

  const { storagePath, lbugPath } = getStoragePaths(repoPath);
  const existingMeta = await loadMeta(storagePath);
  if (!existingMeta) {
    // Caller is supposed to gate this, but be defensive — Phase B must
    // never run without a prior meta because surgical insertion into an
    // empty DB has no test coverage.
    throw new Error(
      'applyIncrementalUpdate called without an existing index — caller must verify meta.json before invoking.',
    );
  }

  const baseReparseFiles = filesToReparse(changeSet.changes);
  let reparseFiles = baseReparseFiles;
  const evictPaths = pathsToDeleteFor(changeSet.changes);

  // ── Phase C: expand by reverse-import closure ────────────────────
  // Read the import map (written by every prior full rebuild). When
  // present, extend `reparseFiles` to include every file that imports
  // any changed file so their cross-file edges get re-emitted.
  // Importers' nodes are also evicted up front so the re-parse can
  // create new ones cleanly.
  const hops = options.reverseImportHops ?? 1;
  const expansionThreshold = options.expansionThreshold ?? 50;
  let expansionApplied = false;
  let importersAdded = 0;

  if (hops > 0 && baseReparseFiles.length > 0) {
    const importMap = await loadImportMap(storagePath);
    if (importMap) {
      const expansion = expandByReverseImports(baseReparseFiles, importMap, hops);
      if (expansion.expanded.length > expansionThreshold) {
        log(
          `Phase C: reverse-import expansion would grow change set to ` +
            `${expansion.expanded.length} (> threshold ${expansionThreshold}); ` +
            `keeping Phase B scope and emitting staleness warning instead.`,
        );
      } else {
        reparseFiles = expansion.expanded;
        importersAdded = expansion.importersAdded;
        expansionApplied = importersAdded > 0;
        // Importers must be evicted too: their old File node has stale
        // outbound edges pointing at the changed targets, and we want
        // the scoped re-parse to write fresh edges into a clean slate.
        for (const f of expansion.expanded) evictPaths.push(f);
        if (expansionApplied) {
          log(
            `Phase C: reverse-import expansion added ${importersAdded} ` +
              `importer file(s) at ${hops} hop(s); change set is now ` +
              `${reparseFiles.length} file(s).`,
          );
        }
      }
    } else {
      log(
        `Phase C: import-map.json missing or version-incompatible; ` +
          `falling back to Phase B (cross-file edges may be stale until next full rebuild).`,
      );
    }
  }

  log(
    `Phase B apply: ${reparseFiles.length} file(s) to re-parse, ${evictPaths.length} path(s) to evict`,
  );

  // ── Step 1: open lbug and delete stale nodes ─────────────────────
  progress('incremental', 10, `Evicting nodes for ${evictPaths.length} changed path(s)`);
  await initLbug(lbugPath);

  let nodesDeleted = 0;
  const filesWithoutPriorNodes: string[] = [];
  try {
    for (const p of evictPaths) {
      try {
        const { deletedNodes } = await deleteNodesForFile(p);
        nodesDeleted += deletedNodes;
        if (deletedNodes === 0) filesWithoutPriorNodes.push(p);
      } catch (err: any) {
        log(`Phase B: deleteNodesForFile(${p}) failed: ${err?.message ?? err}`);
        throw err;
      }
    }
  } finally {
    // Close before running the pipeline — the pipeline does not need
    // lbug, and keeping the writer connection open across the long
    // parse phase is unnecessary contention.
    await closeLbug();
  }

  log(`Phase B: evicted ${nodesDeleted} node(s) across ${evictPaths.length} path(s)`);

  // ── Step 2: scoped pipeline ──────────────────────────────────────
  let partialGraphNodes: GraphNode[] = [];
  let partialGraphRels: GraphRelationship[] = [];
  let filesProcessed = 0;

  if (reparseFiles.length > 0) {
    progress('incremental', 30, `Re-parsing ${reparseFiles.length} file(s)`);
    const partial = await runPipelineForFiles(repoPath, reparseFiles, (p) => {
      // Compress the scoped pipeline's 0-100 into our 30-70 band.
      const scaled = 30 + Math.round(p.percent * 0.4);
      progress('incremental', scaled, p.message ?? p.phase);
    });
    filesProcessed = partial.totalFileCount;
    partialGraphNodes = Array.from(partial.graph.iterNodes());
    partialGraphRels = Array.from(partial.graph.iterRelationships());
    log(
      `Phase B: scoped pipeline emitted ${partialGraphNodes.length} node(s), ${partialGraphRels.length} edge(s)`,
    );
  } else {
    log('Phase B: no files to re-parse (deletions only)');
  }

  // ── Step 3: bulk-insert into existing lbug ───────────────────────
  let nodesInserted = 0;
  let relsInserted = 0;
  let relsSkipped = 0;

  if (partialGraphNodes.length > 0 || partialGraphRels.length > 0) {
    progress('incremental', 70, 'Inserting new nodes/edges into LadybugDB');
    if (partialGraphNodes.length > 0) {
      const nodesPayload = partialGraphNodes.map((n) => ({
        label: n.label,
        properties: { id: n.id, ...n.properties },
      }));
      const result = await batchInsertNodesToLbug(nodesPayload, lbugPath);
      nodesInserted = result.inserted;
      if (result.failed > 0) {
        log(`Phase B: ${result.failed} node insert(s) failed (likely PK collisions or schema gaps)`);
      }
    }
    if (partialGraphRels.length > 0) {
      const relsPayload = partialGraphRels.map((r) => ({
        sourceId: r.sourceId,
        targetId: r.targetId,
        type: r.type,
        confidence: r.confidence,
        reason: r.reason,
        step: r.step,
      }));
      const result = await batchInsertRelsToLbug(relsPayload, lbugPath);
      relsInserted = result.inserted;
      relsSkipped = result.skipped;
      if (result.skipped > 0) {
        log(
          `Phase B: ${result.skipped} edge(s) skipped — endpoints not in graph (expected with cross-file staleness)`,
        );
      }
    }
  }

  // ── Step 4: refresh stats and persist meta ───────────────────────
  progress('incremental', 90, 'Refreshing meta.json');
  await initLbug(lbugPath);
  let stats = { nodes: 0, edges: 0 };
  try {
    stats = await getLbugStats();
  } finally {
    await closeLbug();
  }

  const repoName =
    options.registryName ??
    getInferredRepoName(repoPath) ??
    path.basename(resolveRepoIdentityRoot(repoPath));
  const remoteUrl = getRemoteUrl(repoPath);
  const newCommit = getCurrentCommit(repoPath);

  const newMeta = {
    repoPath,
    lastCommit: newCommit,
    indexedAt: new Date().toISOString(),
    remoteUrl,
    stats: {
      ...(existingMeta.stats ?? {}),
      nodes: stats.nodes,
      edges: stats.edges,
    },
  };
  await saveMeta(storagePath, newMeta);
  await registerRepo(repoPath, newMeta, {
    name: options.registryName,
    allowDuplicateName: options.allowDuplicateName,
  });

  // ── Step 5: build the staleness disclosure ───────────────────────
  // Phase C: when reverse-import expansion ran, the importers of every
  // changed file were re-parsed too, so their cross-file edges are
  // fresh. Staleness is empty in that case. When the import map was
  // missing or the expansion was skipped (hops=0 or over threshold),
  // we fall back to Phase B's contract: cross-file edges TO reparsed
  // files may have been deleted with the file's old nodes and not
  // recreated.
  const crossFileTargetsAffected = expansionApplied ? [] : baseReparseFiles;

  progress('incremental', 100, 'Phase B/C apply complete');

  return {
    repoName,
    repoPath,
    filesProcessed,
    nodesDeleted,
    nodesInserted,
    relsInserted,
    relsSkipped,
    filesWithoutPriorNodes,
    stats,
    staleness: { crossFileTargetsAffected },
    reverseImportExpansion: { expansionApplied, importersAdded, hops },
  };
}
