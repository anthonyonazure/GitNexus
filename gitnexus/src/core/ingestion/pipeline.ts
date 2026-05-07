/**
 * Pipeline orchestrator — dependency-ordered ingestion pipeline.
 *
 * The pipeline is composed of named phases with explicit dependencies.
 * Each phase is defined in its own file under `pipeline-phases/`.
 * The runner in `pipeline-phases/runner.ts` executes phases in
 * topological order, passing typed outputs from upstream phases as
 * inputs to downstream phases.
 *
 * To add a new phase:
 * 1. Create a new file in `pipeline-phases/` following the pattern
 * 2. Export it from `pipeline-phases/index.ts`
 * 3. Add it to the `ALL_PHASES` array below
 *
 * See ARCHITECTURE.md for the full phase dependency diagram.
 */

import { createKnowledgeGraph } from '../graph/graph.js';
import { type PipelineProgress } from 'gitnexus-shared';
import { PipelineResult } from '../../types/pipeline.js';
import {
  runPipeline,
  getPhaseOutput,
  scanPhase,
  structurePhase,
  markdownPhase,
  cobolPhase,
  parsePhase,
  routesPhase,
  toolsPhase,
  ormPhase,
  crossFilePhase,
  scopeResolutionPhase,
  mroPhase,
  communitiesPhase,
  processesPhase,
  type PipelinePhase,
  type CommunitiesOutput,
  type ProcessesOutput,
} from './pipeline-phases/index.js';
import { buildScanFromListPhase } from './pipeline-phases/scan-from-list.js';
import type { KnowledgeGraph } from '../graph/types.js';

export interface PipelineOptions {
  /** Skip MRO, community detection, and process extraction for faster test runs. */
  skipGraphPhases?: boolean;
  /** Force sequential parsing (no worker pool). Useful for testing the sequential path. */
  skipWorkers?: boolean;
  /**
   * @internal Test-only override for worker-pool gating thresholds.
   * When unset, production defaults apply (15 files OR 512 KB total bytes).
   * Setting either field lowers the corresponding threshold so small test
   * fixtures can still exercise the worker-pool path. Do not use from
   * production call sites.
   */
  workerThresholdsForTest?: {
    minFiles?: number;
    minBytes?: number;
  };
}

// ── Phase registry ─────────────────────────────────────────────────────────

/**
 * All pipeline phases with their dependency relationships.
 *
 * Phase dependency graph:
 *
 *   scan → structure → [markdown, cobol] → parse → [routes, tools, orm]
 *     → crossFile → mro → communities → processes
 *
 * To add a new phase: create a file in pipeline-phases/, export the phase
 * object, and add it to the appropriate position in this array.
 */
function buildPhaseList(options?: PipelineOptions): PipelinePhase[] {
  const phases: PipelinePhase[] = [
    scanPhase,
    structurePhase,
    markdownPhase,
    cobolPhase,
    parsePhase,
    routesPhase,
    toolsPhase,
    ormPhase,
    crossFilePhase,
    scopeResolutionPhase,
  ];

  if (!options?.skipGraphPhases) {
    phases.push(mroPhase, communitiesPhase, processesPhase);
  }

  return phases;
}

// ── Pipeline orchestrator ─────────────────────────────────────────────────

export const runPipelineFromRepo = async (
  repoPath: string,
  onProgress: (progress: PipelineProgress) => void,
  options?: PipelineOptions,
): Promise<PipelineResult> => {
  const graph = createKnowledgeGraph();
  const pipelineStart = Date.now();

  const phases = buildPhaseList(options);

  const results = await runPipeline(phases, {
    repoPath,
    graph,
    onProgress,
    options,
    pipelineStart,
  });

  // Extract final results for the PipelineResult contract
  const { totalFiles, usedWorkerPool } = getPhaseOutput<{
    totalFiles: number;
    usedWorkerPool: boolean;
  }>(results, 'parse');

  let communityResult: CommunitiesOutput['communityResult'] | undefined;
  let processResult: ProcessesOutput['processResult'] | undefined;

  if (!options?.skipGraphPhases) {
    communityResult = getPhaseOutput<CommunitiesOutput>(results, 'communities').communityResult;
    processResult = getPhaseOutput<ProcessesOutput>(results, 'processes').processResult;
  }

  onProgress({
    phase: 'complete',
    percent: 100,
    message:
      communityResult && processResult
        ? `Graph complete! ${communityResult.stats.totalCommunities} communities, ${processResult.stats.totalProcesses} processes detected.`
        : 'Graph complete! (graph phases skipped)',
    stats: {
      filesProcessed: totalFiles,
      totalFiles,
      nodesCreated: graph.nodeCount,
    },
  });

  return {
    graph,
    repoPath,
    totalFileCount: totalFiles,
    communityResult,
    processResult,
    usedWorkerPool,
  };
};

// ── Scoped pipeline (Phase B incremental indexing) ────────────────────────

export interface PartialPipelineResult {
  graph: KnowledgeGraph;
  repoPath: string;
  fileList: readonly string[];
  totalFileCount: number;
}

/**
 * Run a **scoped** ingestion pipeline over a caller-supplied file list,
 * returning a partial knowledge graph that contains only nodes/edges
 * derived from those files.
 *
 * Used by Phase B of incremental indexing
 * (`applyIncrementalUpdate` in `core/incremental/apply.ts`). The orchestrator
 * deletes the changed files' existing nodes from LadybugDB, runs this
 * function, and inserts the partial graph back into the same database
 * without touching the unchanged majority.
 *
 * **Phases run:** scan-from-list → structure → markdown → cobol → parse
 * → routes → tools → orm.
 *
 * **Phases skipped:** crossFile, scopeResolution, mro, communities,
 * processes. Skipping cross-file resolution is the documented staleness
 * trade-off — IMPORTS/CALLS edges from unchanged files into changed
 * files are lost until the next full re-index. This is the contract the
 * `--incremental --apply` flag commits to. Communities and processes
 * are also skipped because their algorithms are global; running them on
 * a partial graph would be incorrect, and re-running them on the merged
 * lbug graph would require a load-back path that does not yet exist.
 */
export const runPipelineForFiles = async (
  repoPath: string,
  fileList: readonly string[],
  onProgress: (progress: PipelineProgress) => void,
  options?: PipelineOptions,
): Promise<PartialPipelineResult> => {
  const graph = createKnowledgeGraph();
  const pipelineStart = Date.now();

  // Phase C: include crossFilePhase so IMPORTS edges between files in
  // the scoped set materialise. crossFile propagates exports through
  // imports and re-resolves bindings; running it on a partial graph
  // is correct for edges whose endpoints are both in the change set —
  // which is exactly what reverse-import expansion guarantees. Edges
  // pointing to files outside the scoped set are intentionally skipped
  // (the documented Phase C trade-off when expansion was bounded by
  // `--incremental-threshold`).
  const phases: PipelinePhase[] = [
    buildScanFromListPhase(fileList),
    structurePhase,
    markdownPhase,
    cobolPhase,
    parsePhase,
    routesPhase,
    toolsPhase,
    ormPhase,
    crossFilePhase,
    scopeResolutionPhase,
  ];

  const results = await runPipeline(phases, {
    repoPath,
    graph,
    onProgress,
    options,
    pipelineStart,
  });

  const { totalFiles } = getPhaseOutput<{ totalFiles: number }>(results, 'parse');

  onProgress({
    phase: 'complete',
    percent: 100,
    message: `Scoped pipeline complete: ${totalFiles} file(s) reparsed (cross-file phases skipped)`,
    stats: {
      filesProcessed: totalFiles,
      totalFiles,
      nodesCreated: graph.nodeCount,
    },
  });

  return {
    graph,
    repoPath,
    fileList,
    totalFileCount: totalFiles,
  };
};
