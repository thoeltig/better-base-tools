import { describe, it, beforeEach, afterEach } from 'node:test';
import { defined, expect } from '../tests/helpers/expect.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { scanKnowledgeTree, collectKnowledgeBases, ownerOf, mergeRoutedResults, combinedFilesToScan, describeSkippedBase } from './knowledge-tree.js';
import type { KnowledgeBase } from './knowledge-tree.js';
import { ScanLockTimeoutError } from './project-scanner.js';
import { KnowledgeConfigError } from './knowledge-config.js';
import { getOrCreateSummaries, toAbsReal } from './summary-merger.js';
import { acquireLock, releaseAllLocks, releaseLock } from './lock.js';
import { execSync } from 'child_process';
import { KNOWLEDGE_DIRECTORY, SUMMARIES_FILE } from '../types.js';
import type { SubKnowledgeRef, SummariesDataStorage } from '../types.js';

let root: string;
let originalCeiling: string | undefined;

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-tree-')));
  originalCeiling = process.env['GIT_CEILING_DIRECTORIES'];
  process.env['GIT_CEILING_DIRECTORIES'] = path.dirname(root);
});

afterEach(() => {
  releaseAllLocks();
  if (originalCeiling === undefined) delete process.env['GIT_CEILING_DIRECTORIES'];
  else process.env['GIT_CEILING_DIRECTORIES'] = originalCeiling;
  fs.rmSync(root, { recursive: true, force: true });
});

const kdirOf = (dir: string): string => path.join(dir, KNOWLEDGE_DIRECTORY);

function makeBase(dir: string, subKnowledge: SubKnowledgeRef[] = []): string {
  fs.mkdirSync(kdirOf(dir), { recursive: true });
  fs.writeFileSync(path.join(kdirOf(dir), SUMMARIES_FILE), JSON.stringify({ generated: '', files: {}, ...(subKnowledge.length ? { subKnowledge } : {}) }));
  return kdirOf(dir);
}

function makeFile(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, 'x');
}

const ref = (location: string): SubKnowledgeRef => ({ location, knowledgeDir: `${location}/${KNOWLEDGE_DIRECTORY}` });

// root -> sub -> sub/deep, each with one own file
function makeTree(): void {
  makeBase(path.join(root, 'sub', 'deep'));
  makeBase(path.join(root, 'sub'), [ref('deep')]);
  makeBase(root, [ref('sub')]);
  makeFile(path.join(root, 'a.ts'));
  makeFile(path.join(root, 'sub', 'b.ts'));
  makeFile(path.join(root, 'sub', 'deep', 'c.ts'));
}

describe('scanKnowledgeTree', () => {
  it('scans root, nested and grandchild bases, each with its own files', async () => {
    makeTree();
    const scanned = await scanKnowledgeTree(root, kdirOf(root));
    expect(scanned.map(s => s.base.projectRoot)).toEqual([root, path.join(root, 'sub'), path.join(root, 'sub', 'deep')]);
    expect(scanned.map(s => s.result.filesToScan)).toEqual([['a.ts'], ['b.ts'], ['c.ts']]);
    expect(combinedFilesToScan(scanned, root).sort()).toEqual(['a.ts', 'sub/b.ts', 'sub/deep/c.ts']);
  });

  it('scans only the sub base when the scope is inside a sub-project', async () => {
    makeTree();
    const scanned = await scanKnowledgeTree(path.join(root, 'sub'), kdirOf(root));
    expect(defined(scanned[0]).result.filesToScan).toEqual([]);
    expect(defined(scanned[1]).result.filesToScan).toEqual(['b.ts']);
    expect(defined(scanned[2]).result.filesToScan).toEqual(['c.ts']);
  });

  it('scans nothing of the sub base when the scope is a plain folder beside it', async () => {
    makeTree();
    makeFile(path.join(root, 'plain', 'p.ts'));
    const scanned = await scanKnowledgeTree(path.join(root, 'plain'), kdirOf(root));
    expect(scanned).toHaveLength(1);
    expect(defined(scanned[0]).result.filesToScan).toEqual(['plain/p.ts']);
  });

  it('skips a ref whose summaries file is missing', async () => {
    makeBase(root, [ref('gone')]);
    makeFile(path.join(root, 'gone', 'g.ts'));
    const scanned = await scanKnowledgeTree(root, kdirOf(root));
    expect(scanned).toHaveLength(1);
    expect(defined(scanned[0]).result.filesToScan).toEqual(['gone/g.ts']);
  });

  it('routes a scope inside a sub-project the root does not reference yet to that sub base', async () => {
    makeBase(path.join(root, 'sub'));
    makeBase(root);
    makeFile(path.join(root, 'sub', 'b.ts'));
    const scanned = await scanKnowledgeTree(path.join(root, 'sub'), kdirOf(root));
    expect(scanned.map(s => s.result.filesToScan)).toEqual([[], ['b.ts']]);
    expect(getOrCreateSummaries(kdirOf(root), root).subKnowledge).toEqual([ref('sub')]);
  });

  it('marks root entries of a sub-project as deleted in a git repository', async () => {
    const git = (cmd: string) => execSync(`git -c user.name=t -c user.email=t@t ${cmd}`, { cwd: root, stdio: 'ignore' });
    git('init');
    makeFile(path.join(root, 'sub', 'b.ts'));
    git('add .');
    git('commit -m init');
    fs.mkdirSync(kdirOf(root), { recursive: true });
    fs.writeFileSync(path.join(kdirOf(root), SUMMARIES_FILE), JSON.stringify({ generated: '', files: { 'sub/b.ts': { sizeChars: 1, lineCount: 1 } } }));
    makeBase(path.join(root, 'sub'));

    const scanned = await scanKnowledgeTree(root, kdirOf(root));
    expect(scanned.map(s => s.result.filesToScan)).toEqual([[], ['b.ts']]);
    expect(getOrCreateSummaries(kdirOf(root), root).files.get(toAbsReal(root, 'sub/b.ts'))?.deleted).toBe(true);
  });

  it('terminates on a ref cycle', async () => {
    makeBase(path.join(root, 'sub'), [{ location: '..', knowledgeDir: `../${KNOWLEDGE_DIRECTORY}` }]);
    makeBase(root, [ref('sub')]);
    const scanned = await scanKnowledgeTree(root, kdirOf(root));
    expect(scanned).toHaveLength(2);
  });
});

describe('collectKnowledgeBases', () => {
  it('walks stored refs root first and skips missing and cyclic ones', () => {
    makeBase(path.join(root, 'sub'), [{ location: '..', knowledgeDir: `../${KNOWLEDGE_DIRECTORY}` }]);
    makeBase(root, [ref('sub'), ref('missing')]);
    expect(collectKnowledgeBases(kdirOf(root)).map(b => b.projectRoot)).toEqual([root, path.join(root, 'sub')]);
  });
});

describe('ownerOf', () => {
  const bases: KnowledgeBase[] = [
    { knowledgeDir: kdirOf('/r'), projectRoot: path.resolve('/r') },
    { knowledgeDir: kdirOf('/r/sub'), projectRoot: path.resolve('/r/sub') },
  ];

  it('returns the deepest containing base', () => {
    expect(ownerOf(path.resolve('/r/sub/x.ts'), bases)).toBe(bases[1]);
    expect(ownerOf(path.resolve('/r/y.ts'), bases)).toBe(bases[0]);
  });

  it('is not fooled by a sibling sharing a name prefix', () => {
    expect(ownerOf(path.resolve('/r/subway/x.ts'), bases)).toBe(bases[0]);
  });

  it('returns undefined outside every base', () => {
    expect(ownerOf(path.resolve('/other/x.ts'), bases)).toBeUndefined();
  });
});

describe('mergeRoutedResults', () => {
  it('writes each result to the owning base with keys relative to it and drops ownerless ones', async () => {
    makeTree();
    const bases = collectKnowledgeBases(kdirOf(root));
    const logs: string[] = [];
    const merged = await mergeRoutedResults(
      [{ path: 'a.ts', summary: 'A' }, { path: 'sub/b.ts', summary: 'B' }, { path: '../outside.ts', summary: 'X' }],
      root, bases, (_level, msg) => logs.push(msg)
    );

    expect(merged).toBe(2);
    expect(logs).toHaveLength(1);
    const rootFiles = getOrCreateSummaries(kdirOf(root), root).files;
    const subRoot = path.join(root, 'sub');
    const subFiles = getOrCreateSummaries(kdirOf(subRoot), subRoot).files;
    expect(rootFiles.get(toAbsReal(root, 'a.ts'))?.summary).toBe('A');
    expect(rootFiles.has(toAbsReal(root, 'sub/b.ts'))).toBe(false);
    expect(subFiles.get(toAbsReal(subRoot, 'b.ts'))?.summary).toBe('B');
    const stored = JSON.parse(fs.readFileSync(path.join(kdirOf(subRoot), SUMMARIES_FILE), 'utf-8')) as SummariesDataStorage;
    expect(Object.keys(stored.files)).toEqual(['b.ts']);
    expect(fs.existsSync(path.join(kdirOf(subRoot), 'summaries.lock'))).toBe(false);
  });

  it('merges into a base whose lock this process already holds and keeps that lock', async () => {
    makeTree();
    const lockFile = path.join(kdirOf(root), 'summaries.lock');
    expect(acquireLock(kdirOf(root))).toBe(true);
    await mergeRoutedResults([{ path: 'a.ts', summary: 'A' }], root, collectKnowledgeBases(kdirOf(root)));
    expect(getOrCreateSummaries(kdirOf(root), root).files.get(toAbsReal(root, 'a.ts'))?.summary).toBe('A');
    expect(fs.existsSync(lockFile)).toBe(true);
    releaseLock(kdirOf(root));
    expect(fs.existsSync(lockFile)).toBe(false);
  });
});

describe('describeSkippedBase', () => {
  it('names a lock timeout as in use by another session', () => {
    const sub = path.join(root, 'sub');
    expect(describeSkippedBase(kdirOf(sub), new ScanLockTimeoutError(kdirOf(sub), 10), root)).toBe('sub (in use by another session)');
  });

  it('names the config file relative to the folder and the reason', () => {
    const configFile = path.join(kdirOf(root), 'config.json');
    expect(describeSkippedBase(kdirOf(root), new KnowledgeConfigError(configFile, 'invalid JSON'), root))
      .toBe('. (.knowledge/config.json: invalid JSON)');
  });

  it('falls back to the error message for any other error', () => {
    expect(describeSkippedBase(kdirOf(path.join(root, 'a', 'b')), new Error('boom'), root)).toBe('a/b (boom)');
  });
});
