/**
 * Discover Command
 *
 * Walks subdirectories from a starting path, identifies sub-folders that
 * are git repositories, and optionally indexes them in a single batch.
 *
 * Three modes:
 *   - default            list found repos (human-readable; --json for machine)
 *   - --analyze          index every found repo sequentially
 *   - --select           interactive checkbox prompt (arrow keys + space)
 *
 * Stops descending into a directory once `.git` is found there, so a single
 * repo never appears twice in the output even when nested worktrees exist.
 */

import path from 'path';
import fs from 'fs/promises';
import v8 from 'v8';
import { execFileSync } from 'child_process';
import { hasGitDir, getInferredRepoName } from '../storage/git.js';
import { runFullAnalysis } from '../core/run-analyze.js';
import { closeLbug } from '../core/lbug/lbug-adapter.js';
import { cliError, cliWarn } from './cli-message.js';

const HEAP_MB = 8192;
const HEAP_FLAG = `--max-old-space-size=${HEAP_MB}`;
const STACK_KB = 4096;
const STACK_FLAG = `--stack-size=${STACK_KB}`;

/** Mirror of analyze.ts's ensureHeap — re-exec with 8GB heap when --analyze runs. */
function ensureHeap(): boolean {
  const nodeOpts = process.env.NODE_OPTIONS || '';
  if (nodeOpts.includes('--max-old-space-size')) return false;
  const v8Heap = v8.getHeapStatistics().heap_size_limit;
  if (v8Heap >= HEAP_MB * 1024 * 1024 * 0.9) return false;

  const cliFlags = [HEAP_FLAG];
  if (!nodeOpts.includes('--stack-size')) cliFlags.push(STACK_FLAG);

  try {
    execFileSync(process.execPath, [...cliFlags, ...process.argv.slice(1)], {
      stdio: 'inherit',
      env: { ...process.env, NODE_OPTIONS: `${nodeOpts} ${HEAP_FLAG}`.trim() },
    });
  } catch (e: any) {
    process.exitCode = e.status ?? 1;
  }
  return true;
}

const DEFAULT_MAX_DEPTH = 3;

/**
 * Directory names that should never be descended into when scanning for
 * sub-repositories. Mirrors the glob-ignore list used by `analyze`'s
 * optional-grammar precheck (analyze.ts:286) plus a few additions for
 * common tool caches.
 */
const SKIP_DIR_NAMES = new Set([
  'node_modules',
  '.gitnexus',
  '.git',
  'dist',
  'build',
  '.next',
  '.cache',
  '.turbo',
  'coverage',
  'target',
  'vendor',
  '.venv',
  '__pycache__',
]);

export interface DiscoverOptions {
  analyze?: boolean;
  select?: boolean;
  json?: boolean;
  maxDepth?: string;
  force?: boolean;
  embeddings?: boolean | string;
  maxFileSize?: string;
  /**
   * Forwarded to analyze. When batch-indexing many repos under `~`, you
   * usually don't want gitnexus rewriting the AGENTS.md / CLAUDE.md
   * gitnexus block or installing skill files into every repo it
   * touches. Setting this skips those side effects across the batch.
   */
  skipAgentsMd?: boolean;
}

interface FoundRepo {
  path: string;
  name: string;
  depth: number;
}

/**
 * Recursively walk `root` collecting directories that contain a `.git`
 * entry. Stops descending into a repo once found (no nested-worktree
 * double-reporting) and skips known noise directories.
 */
export async function findSubRepos(root: string, maxDepth: number): Promise<FoundRepo[]> {
  const found: FoundRepo[] = [];

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;

    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      // Skip hidden dirs except the scan root itself — `.config`, `.local`,
      // etc. rarely contain user repos and frequently contain noise.
      if (entry.name.startsWith('.')) continue;

      const sub = path.join(dir, entry.name);
      if (hasGitDir(sub)) {
        const inferred = getInferredRepoName(sub);
        found.push({
          path: sub,
          name: inferred ?? entry.name,
          depth: depth + 1,
        });
        // Don't descend — caller wants this repo as one unit, not its
        // submodules / nested worktrees.
        continue;
      }
      await walk(sub, depth + 1);
    }
  }

  await walk(root, 0);
  found.sort((a, b) => a.path.localeCompare(b.path));
  return found;
}

function formatRepoLine(repo: FoundRepo, root: string, index: number): string {
  const rel = path.relative(root, repo.path) || '.';
  const indexCol = `[${index + 1}]`.padEnd(5);
  return `  ${indexCol} ${repo.name.padEnd(28)}  ${rel}`;
}

async function analyzeOne(
  repoPath: string,
  options: DiscoverOptions,
): Promise<{ ok: boolean; message: string }> {
  let embeddingsNodeLimit: number | undefined;
  if (typeof options.embeddings === 'string') {
    const parsed = Number(options.embeddings);
    if (Number.isInteger(parsed) && parsed >= 0) {
      embeddingsNodeLimit = parsed;
    }
  }
  const embeddingsEnabled = !!options.embeddings;

  if (options.maxFileSize) {
    process.env.GITNEXUS_MAX_FILE_SIZE = options.maxFileSize;
  }

  let lastPercent = -1;
  try {
    const result = await runFullAnalysis(
      repoPath,
      {
        force: options.force,
        embeddings: embeddingsEnabled,
        embeddingsNodeLimit,
        skipAgentsMd: options.skipAgentsMd,
      },
      {
        onProgress: (_phase, percent, message) => {
          // Coalesce frequent progress callbacks into 10% buckets to keep
          // batch output readable. `runFullAnalysis` calls onProgress
          // many times per phase; printing every tick clobbers the
          // multi-repo summary view.
          const bucket = Math.floor(percent / 10) * 10;
          if (bucket !== lastPercent) {
            lastPercent = bucket;
            process.stderr.write(`    ${String(percent).padStart(3)}% ${message}\n`);
          }
        },
        onLog: (msg) => process.stderr.write(`    ${msg}\n`),
      },
    );

    if (result.alreadyUpToDate) {
      return { ok: true, message: 'already up to date' };
    }
    const s = result.stats;
    return {
      ok: true,
      message: `${(s.nodes ?? 0).toLocaleString()} nodes, ${(s.edges ?? 0).toLocaleString()} edges, ${s.communities ?? 0} clusters, ${s.processes ?? 0} flows`,
    };
  } catch (err: any) {
    return { ok: false, message: err?.message ?? String(err) };
  }
}

export const discoverCommand = async (inputPath?: string, options?: DiscoverOptions) => {
  if ((options?.analyze || options?.select) && ensureHeap()) return;

  const root = path.resolve(inputPath ?? process.cwd());
  try {
    const stat = await fs.stat(root);
    if (!stat.isDirectory()) {
      cliError(`  ${root} is not a directory.\n`);
      process.exitCode = 1;
      return;
    }
  } catch {
    cliError(`  ${root} does not exist.\n`);
    process.exitCode = 1;
    return;
  }

  const maxDepth = (() => {
    if (!options?.maxDepth) return DEFAULT_MAX_DEPTH;
    const parsed = Number(options.maxDepth);
    if (!Number.isInteger(parsed) || parsed < 1) {
      cliWarn(`  --max-depth must be a positive integer; using default ${DEFAULT_MAX_DEPTH}.`);
      return DEFAULT_MAX_DEPTH;
    }
    return parsed;
  })();

  const repos = await findSubRepos(root, maxDepth);

  if (repos.length === 0) {
    if (options?.json) {
      process.stdout.write(JSON.stringify({ root, repos: [] }) + '\n');
    } else {
      console.log(`\n  No git repositories found under ${root} (depth ${maxDepth}).\n`);
    }
    return;
  }

  if (options?.json) {
    process.stdout.write(
      JSON.stringify(
        {
          root,
          maxDepth,
          repos: repos.map((r) => ({ name: r.name, path: r.path, depth: r.depth })),
        },
        null,
        2,
      ) + '\n',
    );
    return;
  }

  console.log(`\n  Found ${repos.length} git repositor${repos.length === 1 ? 'y' : 'ies'} under ${root}\n`);
  for (let i = 0; i < repos.length; i++) {
    console.log(formatRepoLine(repos[i], root, i));
  }
  console.log('');

  let toAnalyze: FoundRepo[] = [];
  if (options?.select) {
    const { checkbox } = await import('@inquirer/prompts');
    try {
      const selected = await checkbox<string>({
        message: 'Select repositories to analyze (space toggles, enter confirms):',
        choices: repos.map((r) => ({
          name: `${r.name}  (${path.relative(root, r.path) || '.'})`,
          value: r.path,
          checked: false,
        })),
        pageSize: Math.min(repos.length, 20),
      });
      toAnalyze = repos.filter((r) => selected.includes(r.path));
    } catch (err: any) {
      // @inquirer/prompts throws on Ctrl-C with name "ExitPromptError".
      if (err?.name === 'ExitPromptError') {
        console.log('  Cancelled.\n');
        return;
      }
      throw err;
    }
    if (toAnalyze.length === 0) {
      console.log('  No repositories selected.\n');
      return;
    }
  } else if (options?.analyze) {
    toAnalyze = repos;
  } else {
    console.log(
      '  Tip: pass --analyze to index all, --select for an interactive picker, or --json for machine output.\n',
    );
    return;
  }

  console.log(`  Analyzing ${toAnalyze.length} repositor${toAnalyze.length === 1 ? 'y' : 'ies'}...\n`);

  const results: Array<{ repo: FoundRepo; ok: boolean; message: string; ms: number }> = [];
  for (let i = 0; i < toAnalyze.length; i++) {
    const repo = toAnalyze[i];
    console.log(`  [${i + 1}/${toAnalyze.length}] ${repo.name}  (${repo.path})`);
    const t0 = Date.now();
    const result = await analyzeOne(repo.path, options ?? {});
    const ms = Date.now() - t0;
    results.push({ repo, ...result, ms });
    const status = result.ok ? 'ok' : 'FAILED';
    console.log(`    ${status} (${(ms / 1000).toFixed(1)}s) — ${result.message}\n`);
  }

  const okCount = results.filter((r) => r.ok).length;
  const failCount = results.length - okCount;
  console.log(`  Done. ${okCount} succeeded, ${failCount} failed.\n`);

  if (failCount > 0) {
    console.log('  Failures:');
    for (const r of results.filter((x) => !x.ok)) {
      console.log(`    - ${r.repo.name}: ${r.message}`);
    }
    console.log('');
    process.exitCode = 1;
  }

  // LadybugDB and ONNX Runtime hold native handles; force-exit per analyze.ts:638.
  await closeLbug().catch(() => {});
  process.exit(process.exitCode ?? 0);
};
