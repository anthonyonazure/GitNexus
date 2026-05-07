/**
 * Change Detector — Phase A of incremental indexing
 *
 * Computes which files changed since the indexed `lastCommit` and decides
 * whether the change set is small/safe enough to permit an incremental
 * rebuild, or whether a full re-index is required.
 *
 * Phase A scope: the detector is run from `analyze --incremental` for
 * **observability only** — the calling pipeline still performs a full
 * re-index even when the verdict is `incremental-eligible`. Persisting the
 * verdict to `.gitnexus/incremental-trace.json` lets Phases B-D consume
 * the same shape without re-deriving it.
 *
 * Out of scope (deferred):
 *   - Per-file graph mutation        → Phase B
 *   - Cross-file import invalidation → Phase C
 *   - Working-tree edit integration  → Phase D (today we surface them as
 *     part of the change set but don't act differently on them)
 */

import { execFileSync } from 'child_process';
import path from 'path';
import fs from 'fs/promises';

/**
 * Files whose modification invalidates global graph assumptions.
 *
 * Each entry is matched against the **basename** of a changed path and
 * the **path suffix** (`endsWith`). Anything matching here forces a full
 * re-index because:
 *   - tsconfig / jsconfig — change module-resolution semantics, so every
 *     import edge in the graph is potentially stale.
 *   - package.json / pnpm-lock — adds/removes/upgrades dependencies; the
 *     resolution graph may bind to entirely different files.
 *   - go.mod / Cargo.toml / pyproject.toml — same logic for non-JS
 *     ecosystems.
 *   - .gitnexusignore — changes which files are indexed at all.
 *
 * Conservative by design: if in doubt, full rebuild. Phase A's job is to
 * be safe, not to maximise the incremental hit rate.
 */
const BAILOUT_BASENAMES = new Set([
  'tsconfig.json',
  'jsconfig.json',
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'go.mod',
  'go.sum',
  'Cargo.toml',
  'Cargo.lock',
  'pyproject.toml',
  'setup.py',
  'setup.cfg',
  'requirements.txt',
  'composer.json',
  'composer.lock',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  '.gitnexusignore',
  '.gitignore',
]);

const BAILOUT_SUFFIXES = ['.csproj', '.fsproj', '.vbproj', '.sln'];

export type ChangeKind = 'added' | 'modified' | 'deleted' | 'renamed' | 'unknown';

export interface FileChange {
  path: string;
  kind: ChangeKind;
  /** Set on renames; the original path before the rename. */
  oldPath?: string;
  /** True when the change came from `git status --porcelain` (uncommitted). */
  uncommitted: boolean;
}

export type IncrementalDecision =
  | { eligible: true; reason: 'small-diff'; changedCount: number }
  | { eligible: false; reason: 'no-prior-index' }
  | { eligible: false; reason: 'commit-unreachable'; lastCommit: string }
  | { eligible: false; reason: 'config-changed'; bailoutFiles: string[] }
  | { eligible: false; reason: 'too-many-changes'; changedCount: number; threshold: number }
  | { eligible: false; reason: 'git-error'; message: string };

export interface ChangeSet {
  fromCommit: string;
  toCommit: string;
  changes: FileChange[];
  decision: IncrementalDecision;
}

export interface DetectChangesOptions {
  /** Hard cap on changed-file count before falling back to full rebuild. */
  threshold?: number;
}

const DEFAULT_THRESHOLD = 50;

function isBailoutPath(p: string): boolean {
  const base = path.basename(p);
  if (BAILOUT_BASENAMES.has(base)) return true;
  return BAILOUT_SUFFIXES.some((suffix) => p.endsWith(suffix));
}

function runGit(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    stdio: ['ignore', 'pipe', 'ignore'],
    encoding: 'utf-8',
  });
}

function isCommitReachable(repoPath: string, from: string, to: string): boolean {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', from, to], {
      cwd: repoPath,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Parse `git diff --name-status -z` output into FileChange entries.
 *
 * The `-z` form null-terminates fields and is the only safe parser for
 * paths containing whitespace, quotes, or newlines. Format:
 *   <STATUS>\0<PATH>\0                   for A/M/D
 *   <R+score>\0<OLD_PATH>\0<NEW_PATH>\0  for renames
 */
function parseNameStatusZ(output: string): FileChange[] {
  const changes: FileChange[] = [];
  // Split on NUL but keep empty segments out.
  const fields = output.split('\0').filter((s) => s.length > 0);
  let i = 0;
  while (i < fields.length) {
    const status = fields[i];
    if (!status) {
      i++;
      continue;
    }
    const code = status[0];
    if (code === 'R' || code === 'C') {
      // Rename or copy: status, old, new
      const oldPath = fields[i + 1];
      const newPath = fields[i + 2];
      changes.push({ path: newPath, kind: 'renamed', oldPath, uncommitted: false });
      i += 3;
      continue;
    }
    const filePath = fields[i + 1];
    const kind: ChangeKind =
      code === 'A' ? 'added' : code === 'M' ? 'modified' : code === 'D' ? 'deleted' : 'unknown';
    changes.push({ path: filePath, kind, uncommitted: false });
    i += 2;
  }
  return changes;
}

/**
 * Parse `git status --porcelain=v1 -z` output into FileChange entries
 * tagged `uncommitted: true`.
 *
 * Porcelain v1 with `-z` emits per record:
 *   XY <path>\0                   for ordinary changes (XY are 2 chars)
 *   XY <new>\0<old>\0             for rename/copy (R or C in X)
 *
 * X is the index status, Y is the working-tree status. We collapse both
 * sides into a single `kind` because Phase A doesn't yet care which side
 * the change is on — only that a re-parse will be needed.
 */
function parsePorcelainZ(output: string): FileChange[] {
  const changes: FileChange[] = [];
  // Records are separated by \0 — but rename records consume an extra \0
  // for the old name, so we walk the raw stream.
  const raw = output;
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === '\0') {
      i++;
      continue;
    }
    const x = raw[i];
    const y = raw[i + 1];
    // Skip the space after XY, then read until the next \0.
    let pathStart = i + 3;
    let pathEnd = raw.indexOf('\0', pathStart);
    if (pathEnd === -1) break;
    const filePath = raw.slice(pathStart, pathEnd);
    let oldPath: string | undefined;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      // Rename/copy carries an additional NUL-terminated old name.
      const oldStart = pathEnd + 1;
      const oldEnd = raw.indexOf('\0', oldStart);
      if (oldEnd !== -1) {
        oldPath = raw.slice(oldStart, oldEnd);
        pathEnd = oldEnd;
      }
    }
    const code = x !== ' ' && x !== '?' ? x : y;
    const kind: ChangeKind =
      code === 'A' || code === '?'
        ? 'added'
        : code === 'D'
          ? 'deleted'
          : code === 'R'
            ? 'renamed'
            : code === 'C'
              ? 'renamed'
              : code === 'M'
                ? 'modified'
                : 'unknown';
    // Filter out untracked directories (git emits `?? path/` with a
    // trailing slash for untracked dirs). The scoped pipeline re-parser
    // expects file paths, not directories — including these would
    // pollute the change set with no-op entries that fail every stat.
    // Also filter empty paths defensively.
    if (filePath && !filePath.endsWith('/')) {
      changes.push({ path: filePath, kind, oldPath, uncommitted: true });
    }
    i = pathEnd + 1;
  }
  return changes;
}

/**
 * Combine committed and uncommitted change lists, deduplicating by path.
 *
 * When a file appears in both lists (committed change + further
 * uncommitted edits), we keep the uncommitted entry — its `kind`
 * reflects the most recent state and its `uncommitted: true` flag is
 * meaningful for downstream phases.
 */
function mergeChanges(committed: FileChange[], uncommitted: FileChange[]): FileChange[] {
  const byPath = new Map<string, FileChange>();
  for (const c of committed) byPath.set(c.path, c);
  for (const u of uncommitted) byPath.set(u.path, u);
  return Array.from(byPath.values()).sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Detect the set of files that have changed between the indexed
 * `lastCommit` and the current working tree, plus the verdict on whether
 * an incremental rebuild is safe.
 *
 * @param repoPath  Absolute path to the repository root.
 * @param lastCommit The commit hash from `meta.json` — `''` when there is
 *   no prior index, in which case the verdict is `no-prior-index`.
 */
export function detectChanges(
  repoPath: string,
  lastCommit: string,
  options: DetectChangesOptions = {},
): ChangeSet {
  const threshold = options.threshold ?? DEFAULT_THRESHOLD;

  let toCommit = '';
  try {
    toCommit = runGit(['rev-parse', 'HEAD'], repoPath).trim();
  } catch (err: any) {
    return {
      fromCommit: lastCommit,
      toCommit: '',
      changes: [],
      decision: { eligible: false, reason: 'git-error', message: err?.message ?? String(err) },
    };
  }

  if (!lastCommit) {
    return {
      fromCommit: '',
      toCommit,
      changes: [],
      decision: { eligible: false, reason: 'no-prior-index' },
    };
  }

  if (!isCommitReachable(repoPath, lastCommit, toCommit)) {
    return {
      fromCommit: lastCommit,
      toCommit,
      changes: [],
      decision: { eligible: false, reason: 'commit-unreachable', lastCommit },
    };
  }

  let committed: FileChange[] = [];
  if (lastCommit !== toCommit) {
    try {
      const out = runGit(
        ['diff', '--name-status', '-z', `${lastCommit}..${toCommit}`],
        repoPath,
      );
      committed = parseNameStatusZ(out);
    } catch (err: any) {
      return {
        fromCommit: lastCommit,
        toCommit,
        changes: [],
        decision: { eligible: false, reason: 'git-error', message: err?.message ?? String(err) },
      };
    }
  }

  let uncommitted: FileChange[] = [];
  try {
    const out = runGit(['status', '--porcelain=v1', '-z'], repoPath);
    uncommitted = parsePorcelainZ(out);
  } catch {
    // status failures are recoverable — treat as no working-tree changes.
    uncommitted = [];
  }

  const changes = mergeChanges(committed, uncommitted);

  // Bailout: any config-affecting file in the change set forces full rebuild.
  const bailoutFiles = changes
    .filter((c) => isBailoutPath(c.path) || (c.oldPath && isBailoutPath(c.oldPath)))
    .map((c) => c.path);
  if (bailoutFiles.length > 0) {
    return {
      fromCommit: lastCommit,
      toCommit,
      changes,
      decision: { eligible: false, reason: 'config-changed', bailoutFiles },
    };
  }

  if (changes.length > threshold) {
    return {
      fromCommit: lastCommit,
      toCommit,
      changes,
      decision: {
        eligible: false,
        reason: 'too-many-changes',
        changedCount: changes.length,
        threshold,
      },
    };
  }

  return {
    fromCommit: lastCommit,
    toCommit,
    changes,
    decision: { eligible: true, reason: 'small-diff', changedCount: changes.length },
  };
}

/**
 * Persist the change set to `.gitnexus/incremental-trace.json` for
 * downstream phases (and for users to inspect with `cat`).
 *
 * Includes a `phase` marker so a later run can detect that the trace was
 * written by Phase A (instrumentation only, full rebuild ran anyway) vs
 * Phase B+ (graph was actually mutated). This guards against confusing
 * logs when a user mixes `gitnexus` versions across runs.
 */
export async function persistTrace(
  storagePath: string,
  changeSet: ChangeSet,
  phase: 'A' | 'B' | 'C' | 'D',
): Promise<void> {
  await fs.mkdir(storagePath, { recursive: true });
  const tracePath = path.join(storagePath, 'incremental-trace.json');
  const payload = {
    phase,
    writtenAt: new Date().toISOString(),
    ...changeSet,
  };
  await fs.writeFile(tracePath, JSON.stringify(payload, null, 2), 'utf-8');
}

/**
 * Format a verdict as a single human-readable line for CLI output.
 */
export function formatDecision(decision: IncrementalDecision): string {
  switch (decision.reason) {
    case 'small-diff':
      return `incremental-eligible: ${decision.changedCount} file(s) changed`;
    case 'no-prior-index':
      return 'full rebuild required: no prior index';
    case 'commit-unreachable':
      return `full rebuild required: indexed commit ${decision.lastCommit.slice(0, 8)} is not reachable from HEAD`;
    case 'config-changed':
      return `full rebuild required: config file(s) changed (${decision.bailoutFiles.slice(0, 3).join(', ')}${decision.bailoutFiles.length > 3 ? ', …' : ''})`;
    case 'too-many-changes':
      return `full rebuild required: ${decision.changedCount} files changed (threshold ${decision.threshold})`;
    case 'git-error':
      return `full rebuild required: git error (${decision.message})`;
  }
}
