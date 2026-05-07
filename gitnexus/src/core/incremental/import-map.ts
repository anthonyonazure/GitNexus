/**
 * Import Map — Phase C of incremental indexing
 *
 * Persisted reverse-import index used by `applyIncrementalUpdate` to
 * expand the change set: when a file changes, every file that imports
 * it is added to the re-parse set so the cross-file edges from those
 * importers are regenerated. This eliminates the documented Phase B
 * staleness for the 1-hop closure.
 *
 * The map is written during every full rebuild from the in-memory
 * graph's `IMPORTS` edges. Each edge has the shape:
 *   File:<importerPath>  -[IMPORTS]->  File:<importedPath>
 * which means the reverse map is `importedPath → [importerPath, ...]`.
 *
 * Storage: `.gitnexus/import-map.json` alongside `meta.json`. Format:
 *   {
 *     "version": 1,
 *     "writtenAt": "2026-05-07T...",
 *     "byImported": { "src/foo.ts": ["src/bar.ts", "src/baz.ts"], ... }
 *   }
 *
 * Versioning: callers MUST handle a missing or version-mismatched file
 * by treating expansion as "unavailable" and falling through to Phase
 * B behavior (with the staleness warning). This keeps Phase C
 * compatible with indexes built by older versions of gitnexus that
 * never wrote a map.
 */

import path from 'path';
import fs from 'fs/promises';
import type { KnowledgeGraph } from '../graph/types.js';

const MAP_VERSION = 1;
const MAP_FILENAME = 'import-map.json';

export interface ImportMapFile {
  version: number;
  writtenAt: string;
  /** Reverse index: imported file path → list of files that import it. */
  byImported: Record<string, string[]>;
}

/**
 * Build a reverse-import index from the in-memory graph.
 *
 * Iterates `IMPORTS` edges, extracts the file paths from the
 * `File:<path>` IDs on each side, and groups by target. Sorts the
 * importer lists for deterministic output (stable diff-friendly file).
 */
export function buildImportMap(graph: KnowledgeGraph): ImportMapFile {
  const reverse = new Map<string, Set<string>>();

  for (const rel of graph.iterRelationshipsByType('IMPORTS')) {
    const importer = stripFilePrefix(rel.sourceId);
    const imported = stripFilePrefix(rel.targetId);
    // Skip edges that don't have both endpoints as File nodes — IMPORTS
    // edges to non-file symbols (rare, but happens for some language
    // providers) cannot drive reverse-importer expansion.
    if (!importer || !imported) continue;
    if (!reverse.has(imported)) reverse.set(imported, new Set());
    reverse.get(imported)!.add(importer);
  }

  const byImported: Record<string, string[]> = {};
  for (const [imported, importers] of reverse) {
    byImported[imported] = Array.from(importers).sort();
  }

  return {
    version: MAP_VERSION,
    writtenAt: new Date().toISOString(),
    byImported,
  };
}

function stripFilePrefix(nodeId: string): string | null {
  // File node IDs look like "File:relative/path/to/file.ts" — see
  // structure-processor.ts and import-processor.ts. Strip the prefix
  // to recover the path; return null for any non-File ID so callers
  // can skip edges that don't fit the reverse-import pattern.
  if (!nodeId.startsWith('File:')) return null;
  return nodeId.slice('File:'.length);
}

export async function saveImportMap(
  storagePath: string,
  importMap: ImportMapFile,
): Promise<void> {
  await fs.mkdir(storagePath, { recursive: true });
  const target = path.join(storagePath, MAP_FILENAME);
  await fs.writeFile(target, JSON.stringify(importMap, null, 2), 'utf-8');
}

/**
 * Load the import map. Returns `null` when the file is missing or has
 * an unrecognised version, which signals to apply.ts that Phase C
 * expansion isn't available (fall through to Phase B with staleness
 * warning).
 */
export async function loadImportMap(storagePath: string): Promise<ImportMapFile | null> {
  const target = path.join(storagePath, MAP_FILENAME);
  try {
    const raw = await fs.readFile(target, 'utf-8');
    const parsed = JSON.parse(raw) as ImportMapFile;
    if (parsed.version !== MAP_VERSION) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Expand a set of changed files by the reverse-import closure.
 *
 * Given `changedFiles` and the import map, returns
 *   `changedFiles ∪ { importer | importer imports any changed file }`.
 *
 * `maxHops` controls how far transitive importers are pulled in:
 *   - `1` (default) — only direct importers. Cheapest, eliminates the
 *     1-hop staleness, leaves transitive call-chain inference stale.
 *   - `n` — chase the closure up to n levels deep. Each hop re-parses
 *     more files. The pipeline still bails out via `--incremental-
 *     threshold` if the expansion grows past the user's budget.
 *
 * Returns the expanded list and a count of how many importers were
 * added — used by callers to decide whether to drop the staleness
 * warning (added > 0 means real expansion happened).
 */
export function expandByReverseImports(
  changedFiles: readonly string[],
  importMap: ImportMapFile,
  maxHops = 1,
): { expanded: string[]; importersAdded: number } {
  const seen = new Set<string>(changedFiles);
  const initialSize = seen.size;

  let frontier: string[] = [...changedFiles];
  for (let hop = 0; hop < maxHops; hop++) {
    const nextFrontier: string[] = [];
    for (const file of frontier) {
      const importers = importMap.byImported[file];
      if (!importers) continue;
      for (const importer of importers) {
        if (!seen.has(importer)) {
          seen.add(importer);
          nextFrontier.push(importer);
        }
      }
    }
    if (nextFrontier.length === 0) break;
    frontier = nextFrontier;
  }

  return {
    expanded: Array.from(seen).sort(),
    importersAdded: seen.size - initialSize,
  };
}
