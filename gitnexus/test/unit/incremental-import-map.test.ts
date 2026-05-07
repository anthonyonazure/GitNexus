import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  buildImportMap,
  saveImportMap,
  loadImportMap,
  expandByReverseImports,
  type ImportMapFile,
} from '../../src/core/incremental/import-map.js';

/** Minimal graph stub matching the interface `buildImportMap` consumes. */
function makeGraph(
  imports: Array<{ from: string; to: string }>,
): { iterRelationshipsByType: (type: string) => IterableIterator<any> } {
  const rels = imports.map(({ from, to }, i) => ({
    id: `IMPORTS:${i}`,
    sourceId: `File:${from}`,
    targetId: `File:${to}`,
    type: 'IMPORTS' as const,
    confidence: 1,
    reason: '',
  }));
  return {
    iterRelationshipsByType: (type: string) =>
      type === 'IMPORTS' ? rels[Symbol.iterator]() : [][Symbol.iterator](),
  };
}

describe('buildImportMap', () => {
  it('groups importers by imported file', () => {
    const graph = makeGraph([
      { from: 'src/a.ts', to: 'src/x.ts' },
      { from: 'src/b.ts', to: 'src/x.ts' },
      { from: 'src/a.ts', to: 'src/y.ts' },
    ]);

    const map = buildImportMap(graph as any);

    expect(map.byImported['src/x.ts']).toEqual(['src/a.ts', 'src/b.ts']);
    expect(map.byImported['src/y.ts']).toEqual(['src/a.ts']);
    expect(map.version).toBe(1);
  });

  it('skips edges whose endpoints are not File:<path>', () => {
    const graph = {
      iterRelationshipsByType: () =>
        [
          {
            id: 'IMPORTS:0',
            sourceId: 'Function:foo',
            targetId: 'File:bar.ts',
            type: 'IMPORTS',
            confidence: 1,
            reason: '',
          },
        ][Symbol.iterator](),
    };

    const map = buildImportMap(graph as any);

    expect(Object.keys(map.byImported)).toHaveLength(0);
  });
});

describe('save/load round-trip', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-importmap-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('persists and reloads byImported', async () => {
    const original: ImportMapFile = {
      version: 1,
      writtenAt: new Date().toISOString(),
      byImported: { 'src/x.ts': ['src/a.ts', 'src/b.ts'] },
    };

    await saveImportMap(dir, original);
    const reloaded = await loadImportMap(dir);

    expect(reloaded?.byImported).toEqual(original.byImported);
  });

  it('returns null when the file is missing', async () => {
    const result = await loadImportMap(dir);
    expect(result).toBeNull();
  });

  it('returns null on version mismatch', async () => {
    await fs.writeFile(
      path.join(dir, 'import-map.json'),
      JSON.stringify({ version: 999, writtenAt: '', byImported: {} }),
      'utf-8',
    );

    const result = await loadImportMap(dir);
    expect(result).toBeNull();
  });
});

describe('expandByReverseImports', () => {
  const map: ImportMapFile = {
    version: 1,
    writtenAt: '',
    byImported: {
      'src/auth.ts': ['src/login.ts', 'src/api.ts'],
      'src/login.ts': ['src/page.ts'],
      'src/util.ts': ['src/auth.ts'],
    },
  };

  it('adds direct importers at 1 hop', () => {
    const { expanded, importersAdded } = expandByReverseImports(['src/auth.ts'], map, 1);

    expect(expanded).toEqual(['src/api.ts', 'src/auth.ts', 'src/login.ts']);
    expect(importersAdded).toBe(2);
  });

  it('chases transitive importers when hops > 1', () => {
    const { expanded } = expandByReverseImports(['src/auth.ts'], map, 2);

    // src/auth.ts -> direct: api.ts, login.ts; login.ts -> page.ts
    expect(expanded).toContain('src/page.ts');
  });

  it('returns the input unchanged when no importers exist', () => {
    const { expanded, importersAdded } = expandByReverseImports(['src/orphan.ts'], map, 5);

    expect(expanded).toEqual(['src/orphan.ts']);
    expect(importersAdded).toBe(0);
  });

  it('hops=0 disables expansion', () => {
    const { expanded, importersAdded } = expandByReverseImports(['src/auth.ts'], map, 0);

    expect(expanded).toEqual(['src/auth.ts']);
    expect(importersAdded).toBe(0);
  });

  it('handles cycles without infinite loop', () => {
    const cyclic: ImportMapFile = {
      version: 1,
      writtenAt: '',
      byImported: { 'a.ts': ['b.ts'], 'b.ts': ['a.ts'] },
    };

    const { expanded } = expandByReverseImports(['a.ts'], cyclic, 10);

    expect(expanded.sort()).toEqual(['a.ts', 'b.ts']);
  });
});
