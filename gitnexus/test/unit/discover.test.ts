import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { findSubRepos } from '../../src/cli/discover.js';

/**
 * The walker uses `hasGitDir` (a stat for `.git`), which accepts either a
 * directory or a file. We create empty `.git` directories to simulate
 * repositories without invoking real git commands.
 */
async function makeRepo(dir: string): Promise<void> {
  await fs.mkdir(path.join(dir, '.git'), { recursive: true });
}

describe('discover.findSubRepos', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-discover-'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('finds direct child repos', async () => {
    await makeRepo(path.join(root, 'a'));
    await makeRepo(path.join(root, 'b'));
    await fs.mkdir(path.join(root, 'c'));

    const found = await findSubRepos(root, 3);

    expect(found.map((r) => r.name).sort()).toEqual(['a', 'b']);
  });

  it('descends through non-repo directories', async () => {
    await fs.mkdir(path.join(root, 'group'));
    await makeRepo(path.join(root, 'group', 'nested'));

    const found = await findSubRepos(root, 3);

    expect(found).toHaveLength(1);
    expect(found[0].name).toBe('nested');
    expect(found[0].depth).toBe(2);
  });

  it('does not descend into a found repo', async () => {
    await makeRepo(path.join(root, 'parent'));
    // A nested .git inside a parent repo (e.g. submodule) must not be
    // double-reported — once we find the parent, we stop walking deeper.
    await makeRepo(path.join(root, 'parent', 'submodule'));

    const found = await findSubRepos(root, 5);

    expect(found.map((r) => r.name)).toEqual(['parent']);
  });

  it('respects max-depth', async () => {
    await fs.mkdir(path.join(root, 'a', 'b', 'c'), { recursive: true });
    await makeRepo(path.join(root, 'a', 'b', 'c', 'deep'));

    expect(await findSubRepos(root, 1)).toHaveLength(0);
    expect((await findSubRepos(root, 4)).map((r) => r.name)).toEqual(['deep']);
  });

  it('skips noise directories (node_modules, dist, etc.)', async () => {
    await makeRepo(path.join(root, 'node_modules', 'pkg'));
    await makeRepo(path.join(root, 'dist', 'shipped'));
    await makeRepo(path.join(root, 'real-repo'));

    const found = await findSubRepos(root, 3);

    expect(found.map((r) => r.name)).toEqual(['real-repo']);
  });

  it('skips hidden directories', async () => {
    await makeRepo(path.join(root, '.config', 'sneaky'));
    await makeRepo(path.join(root, 'visible'));

    const found = await findSubRepos(root, 3);

    expect(found.map((r) => r.name)).toEqual(['visible']);
  });

  it('returns sorted results', async () => {
    await makeRepo(path.join(root, 'zebra'));
    await makeRepo(path.join(root, 'alpha'));
    await makeRepo(path.join(root, 'mango'));

    const found = await findSubRepos(root, 3);

    expect(found.map((r) => r.name)).toEqual(['alpha', 'mango', 'zebra']);
  });
});
