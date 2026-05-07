/**
 * Phase: scanFromList
 *
 * Variant of `scanPhase` that takes a precomputed list of repo-relative
 * file paths and emits the same {@link ScanOutput} shape, **without**
 * walking the filesystem. Used by Phase B incremental indexing
 * (`runPipelineForFiles`) so the scoped pipeline only sees the files
 * that actually changed.
 *
 * The full-filesystem scanner (`scanPhase`) is left untouched — keeping
 * the two paths separate avoids accidentally degrading the well-tested
 * full-rebuild walker with conditional logic.
 */

import path from 'path';
import fs from 'fs/promises';
import type { PipelinePhase, PipelineContext } from './types.js';
import type { ScanOutput } from './scan.js';

export interface ScanFromListContext extends PipelineContext {
  /** Repo-relative paths the scoped pipeline should process. */
  readonly fileList: readonly string[];
}

/**
 * Build a phase whose output mimics `scanPhase` but is sourced from a
 * caller-supplied list. The phase has no upstream deps so it can act as
 * the root of a partial pipeline.
 */
export function buildScanFromListPhase(fileList: readonly string[]): PipelinePhase<ScanOutput> {
  return {
    name: 'scan',
    deps: [],

    async execute(ctx: PipelineContext): Promise<ScanOutput> {
      ctx.onProgress({
        phase: 'extracting',
        percent: 0,
        message: `Scoped scan: ${fileList.length} file(s) from change set`,
      });

      const scannedFiles: { path: string; size: number }[] = [];
      for (const rel of fileList) {
        const abs = path.join(ctx.repoPath, rel);
        let size = 0;
        try {
          const stat = await fs.stat(abs);
          size = stat.size;
        } catch {
          // The file may have been deleted between change detection and
          // scoped scan — skip cleanly. The caller (`applyIncrementalUpdate`)
          // already handled deletions via `deleteNodesForFile` before the
          // pipeline ran.
          continue;
        }
        scannedFiles.push({ path: rel, size });
      }

      const allPaths = scannedFiles.map((f) => f.path);

      ctx.onProgress({
        phase: 'extracting',
        percent: 15,
        message: `Scoped scan complete: ${scannedFiles.length} file(s) ready for parse`,
      });

      return {
        scannedFiles,
        allPaths,
        totalFiles: scannedFiles.length,
      };
    },
  };
}
