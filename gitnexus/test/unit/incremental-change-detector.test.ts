import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import {
  detectChanges,
  persistTrace,
  formatDecision,
} from '../../src/core/incremental/change-detector.js';

/**
 * The detector shells out to `git`, so these tests build small real
 * repositories in temp dirs. Any test machine has git on PATH.
 */
async function makeRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-incr-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function commit(dir: string, message: string): string {
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-q', '-m', message], { cwd: dir, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf-8' }).trim();
}

describe('detectChanges', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await makeRepo();
  });

  afterEach(async () => {
    await fs.rm(repo, { recursive: true, force: true });
  });

  it('returns no-prior-index when lastCommit is empty', async () => {
    await fs.writeFile(path.join(repo, 'a.ts'), 'export const a = 1;');
    commit(repo, 'init');

    const result = detectChanges(repo, '');

    expect(result.decision).toEqual({ eligible: false, reason: 'no-prior-index' });
  });

  it('reports incremental-eligible for a small modified diff', async () => {
    await fs.writeFile(path.join(repo, 'a.ts'), 'export const a = 1;');
    const c1 = commit(repo, 'init');

    await fs.writeFile(path.join(repo, 'a.ts'), 'export const a = 2;');
    commit(repo, 'modify');

    const result = detectChanges(repo, c1);

    expect(result.decision.eligible).toBe(true);
    expect(result.changes).toHaveLength(1);
    expect(result.changes[0]).toMatchObject({ path: 'a.ts', kind: 'modified' });
  });

  it('detects added and deleted files', async () => {
    await fs.writeFile(path.join(repo, 'a.ts'), 'a');
    const c1 = commit(repo, 'init');

    await fs.writeFile(path.join(repo, 'b.ts'), 'b');
    await fs.unlink(path.join(repo, 'a.ts'));
    commit(repo, 'churn');

    const result = detectChanges(repo, c1);

    const byPath = new Map(result.changes.map((c) => [c.path, c.kind]));
    expect(byPath.get('a.ts')).toBe('deleted');
    expect(byPath.get('b.ts')).toBe('added');
  });

  it('forces full rebuild when a config file changes', async () => {
    await fs.writeFile(path.join(repo, 'a.ts'), 'a');
    await fs.writeFile(path.join(repo, 'tsconfig.json'), '{}');
    const c1 = commit(repo, 'init');

    await fs.writeFile(path.join(repo, 'tsconfig.json'), '{"strict": true}');
    commit(repo, 'config bump');

    const result = detectChanges(repo, c1);

    expect(result.decision).toMatchObject({
      eligible: false,
      reason: 'config-changed',
    });
    if (result.decision.eligible === false && result.decision.reason === 'config-changed') {
      expect(result.decision.bailoutFiles).toContain('tsconfig.json');
    }
  });

  it('forces full rebuild when changes exceed the threshold', async () => {
    await fs.writeFile(path.join(repo, 'seed.ts'), 'seed');
    const c1 = commit(repo, 'init');

    for (let i = 0; i < 6; i++) {
      await fs.writeFile(path.join(repo, `f${i}.ts`), `export const x${i} = ${i};`);
    }
    commit(repo, 'flood');

    const result = detectChanges(repo, c1, { threshold: 3 });

    expect(result.decision).toMatchObject({
      eligible: false,
      reason: 'too-many-changes',
      threshold: 3,
    });
  });

  it('forces full rebuild when lastCommit is unreachable', async () => {
    await fs.writeFile(path.join(repo, 'a.ts'), 'a');
    commit(repo, 'init');

    const result = detectChanges(repo, 'deadbeef00000000000000000000000000000000');

    expect(result.decision).toMatchObject({
      eligible: false,
      reason: 'commit-unreachable',
    });
  });

  it('captures uncommitted working-tree edits', async () => {
    await fs.writeFile(path.join(repo, 'a.ts'), 'a');
    const c1 = commit(repo, 'init');

    await fs.writeFile(path.join(repo, 'a.ts'), 'a-edited');
    await fs.writeFile(path.join(repo, 'new.ts'), 'new file');

    const result = detectChanges(repo, c1);

    const byPath = new Map(result.changes.map((c) => [c.path, c]));
    expect(byPath.get('a.ts')?.uncommitted).toBe(true);
    expect(byPath.get('new.ts')?.uncommitted).toBe(true);
  });

  it('handles paths with spaces correctly (NUL parser)', async () => {
    await fs.writeFile(path.join(repo, 'has space.ts'), 'a');
    const c1 = commit(repo, 'init');

    await fs.writeFile(path.join(repo, 'has space.ts'), 'b');
    commit(repo, 'modify');

    const result = detectChanges(repo, c1);

    expect(result.changes.map((c) => c.path)).toContain('has space.ts');
  });

  it('skips untracked directories from the working-tree change set', async () => {
    await fs.writeFile(path.join(repo, 'a.ts'), 'a');
    const c1 = commit(repo, 'init');

    // Create an untracked directory with a file inside. git status
    // normally collapses untracked dirs to `dir/` — the change detector
    // must filter that to avoid feeding directory paths to the scoped
    // re-parser (#discover-Phase-D).
    await fs.mkdir(path.join(repo, 'subdir'));
    await fs.writeFile(path.join(repo, 'subdir', 'inside.ts'), 'inside');

    const result = detectChanges(repo, c1);

    const paths = result.changes.map((c) => c.path);
    // The directory entry must NOT appear; the file inside it MAY appear
    // (depending on git's untracked-files mode).
    expect(paths).not.toContain('subdir/');
    for (const p of paths) {
      expect(p.endsWith('/')).toBe(false);
    }
  });

  it('persists the trace to disk with the phase marker', async () => {
    await fs.writeFile(path.join(repo, 'a.ts'), 'a');
    const c1 = commit(repo, 'init');
    await fs.writeFile(path.join(repo, 'a.ts'), 'b');
    commit(repo, 'modify');

    const changeSet = detectChanges(repo, c1);
    const storagePath = path.join(repo, '.gitnexus');
    await persistTrace(storagePath, changeSet, 'A');

    const written = JSON.parse(
      await fs.readFile(path.join(storagePath, 'incremental-trace.json'), 'utf-8'),
    );
    expect(written.phase).toBe('A');
    expect(written.changes).toHaveLength(1);
  });
});

describe('formatDecision', () => {
  it('renders each verdict as a single line', () => {
    expect(formatDecision({ eligible: true, reason: 'small-diff', changedCount: 3 })).toContain(
      '3 file(s)',
    );
    expect(formatDecision({ eligible: false, reason: 'no-prior-index' })).toContain('no prior');
    expect(
      formatDecision({
        eligible: false,
        reason: 'config-changed',
        bailoutFiles: ['tsconfig.json'],
      }),
    ).toContain('tsconfig.json');
    expect(
      formatDecision({
        eligible: false,
        reason: 'too-many-changes',
        changedCount: 100,
        threshold: 50,
      }),
    ).toContain('100');
  });
});
