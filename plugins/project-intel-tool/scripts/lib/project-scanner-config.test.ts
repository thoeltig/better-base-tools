import { describe, it, beforeEach, afterEach } from 'node:test';
import { defined, expect } from '../tests/helpers/expect.js';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';
import { discoverSubKnowledge, scanProject } from './project-scanner.js';
import { scanKnowledgeTree } from './knowledge-tree.js';
import { KnowledgeConfigError } from './knowledge-config.js';
import { getOrCreateSummaries, toAbsReal } from './summary-merger.js';
import { PathRules } from './path-rules.js';
import { releaseAllLocks } from './lock.js';
import { CONFIG_FILE, KNOWLEDGE_DIRECTORY, SUMMARIES_FILE } from '../types.js';

let root: string;
let kdir: string;
let originalCeiling: string | undefined;

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-cfgscan-')));
  kdir = path.join(root, KNOWLEDGE_DIRECTORY);
  originalCeiling = process.env['GIT_CEILING_DIRECTORIES'];
  process.env['GIT_CEILING_DIRECTORIES'] = path.dirname(root);
});

afterEach(() => {
  releaseAllLocks();
  if (originalCeiling === undefined) delete process.env['GIT_CEILING_DIRECTORIES'];
  else process.env['GIT_CEILING_DIRECTORIES'] = originalCeiling;
  fs.rmSync(root, { recursive: true, force: true });
});

function makeFile(rel: string): void {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, 'x');
}

function makeBase(dir: string, config?: unknown, subKnowledge: unknown[] = []): string {
  const dirKdir = path.join(dir, KNOWLEDGE_DIRECTORY);
  fs.mkdirSync(dirKdir, { recursive: true });
  fs.writeFileSync(path.join(dirKdir, SUMMARIES_FILE), JSON.stringify({ generated: '', files: {}, ...(subKnowledge.length ? { subKnowledge } : {}) }));
  if (config !== undefined) fs.writeFileSync(path.join(dirKdir, CONFIG_FILE), typeof config === 'string' ? config : JSON.stringify(config));
  return dirKdir;
}

async function scanned(location: string = root): Promise<string[]> {
  return (await scanProject(location, kdir)).filesToScan.sort();
}

function git(cmd: string): void {
  execSync(`git -c user.name=t -c user.email=t@t ${cmd}`, { cwd: root, stdio: 'ignore' });
}

/** Initialises a repository in root; `ignore` goes to .git/info/exclude so no .gitignore shows up as a file. */
function gitInit(ignore: string): void {
  git('init');
  fs.appendFileSync(path.join(root, '.git', 'info', 'exclude'), ignore);
  git('add .');
  git('commit -m init');
}

const CASES: { name: string; files: string[]; config: unknown; expected: string[] }[] = [
  { name: 'excludes a folder', files: ['a.ts', 'gen/g.ts'], config: { exclude: ['gen'] }, expected: ['a.ts'] },
  {
    name: 'scans an included file inside an excluded folder',
    files: ['a.ts', 'gen/keep.ts', 'gen/other.ts'], config: { exclude: ['gen'], include: ['gen/keep.ts'] },
    expected: ['a.ts', 'gen/keep.ts'],
  },
  {
    name: 'scans an included subfolder inside an excluded folder',
    files: ['a.ts', 'gen/keep/k.ts', 'gen/other.ts'], config: { exclude: ['gen'], include: ['gen/keep'] },
    expected: ['a.ts', 'gen/keep/k.ts'],
  },
  {
    name: 'lets a deeper exclude win inside an include',
    files: ['docs/z.ts', 'docs/api/x.ts', 'docs/api/internal/y.ts'],
    config: { exclude: ['docs', 'docs/api/internal'], include: ['docs/api'] },
    expected: ['docs/api/x.ts'],
  },
  {
    name: 'pierces an ignored dir above an include but not below it',
    files: ['node_modules/pkg/i.js', 'node_modules/pkg/dist/d.js', 'node_modules/other/o.js', 'tools/a.ts', 'tools/node_modules/n.js'],
    config: { include: ['node_modules/pkg', 'tools'] },
    expected: ['node_modules/pkg/i.js', 'tools/a.ts'],
  },
  { name: 'ignores the default dirs without a config', files: ['a.ts', 'node_modules/n.js', 'dist/d.js'], config: undefined, expected: ['a.ts'] },
  { name: 'scans node_modules with ignoredDirs []', files: ['a.ts', 'node_modules/n.js', 'dist/d.js'], config: { ignoredDirs: [] }, expected: ['a.ts', 'dist/d.js', 'node_modules/n.js'] },
  { name: 'ignores only the listed ignoredDirs', files: ['a.ts', 'docs/d.md', 'node_modules/n.js'], config: { ignoredDirs: ['docs'] }, expected: ['a.ts', 'node_modules/n.js'] },
];

describe('scanProject with a knowledge base config', () => {
  describe('file system mode', () => {
    for (const c of CASES) {
      it(c.name, async () => {
        for (const f of c.files) makeFile(f);
        makeBase(root, c.config);
        expect(await scanned()).toEqual(c.expected);
      });
    }
  });

  describe('git mode', () => {
    for (const c of CASES) {
      it(c.name, async () => {
        for (const f of c.files) makeFile(f);
        makeBase(root, c.config);
        gitInit('.knowledge\n');
        makeFile('untracked.ts'); // only git mode leaves it out, which proves the git path ran
        expect(await scanned()).toEqual(c.expected);
      });
    }

    it('picks up an untracked, gitignored file inside an included path', async () => {
      makeFile('a.ts');
      makeFile('gen/tracked.ts');
      makeBase(root, { exclude: ['gen'], include: ['gen/keep'] });
      gitInit('.knowledge\ngen/keep/\n');
      makeFile('gen/keep/ignored.ts');
      expect(await scanned()).toEqual(['a.ts', 'gen/keep/ignored.ts']);
    });

    it('marks an entry deleted once the config excludes it', async () => {
      makeFile('a.ts');
      makeFile('gen/g.ts');
      makeBase(root);
      gitInit('.knowledge\n');
      expect(await scanned()).toEqual(['a.ts', 'gen/g.ts']);
      expect(getOrCreateSummaries(kdir, root).files.get(toAbsReal(root, 'gen/g.ts'))?.deleted).toBe(false);

      fs.writeFileSync(path.join(kdir, CONFIG_FILE), JSON.stringify({ exclude: ['gen'] }));
      await scanProject(root, kdir);

      const files = getOrCreateSummaries(kdir, root).files;
      expect(files.get(toAbsReal(root, 'gen/g.ts'))?.deleted).toBe(true);
      expect(files.get(toAbsReal(root, 'a.ts'))?.deleted).toBe(false);
    });
  });

  it('resolves paths against the base root, not the scan location', async () => {
    makeFile('src/s.ts');
    makeFile('src/generated/g.ts');
    makeBase(root, { exclude: ['src/generated'] });
    expect(await scanned(path.join(root, 'src'))).toEqual(['src/s.ts']);
  });

  it('accepts backslash paths', async () => {
    makeFile('src/s.ts');
    makeFile('src/generated/g.ts');
    makeBase(root, { exclude: ['src\\generated'] });
    expect(await scanned()).toEqual(['src/s.ts']);
  });

  it('reports warnings of the config in the result', async () => {
    makeFile('a.ts');
    makeBase(root, { exclude: ['../outside'], bogus: [] });
    const result = await scanProject(root, kdir);
    expect(result.warnings).toHaveLength(2);
    expect(result.filesToScan).toEqual(['a.ts']);
  });

  it('rejects an invalid config with KnowledgeConfigError and leaves the base untouched', async () => {
    makeFile('a.ts');
    makeBase(root, '{ nope');
    const before = fs.readFileSync(path.join(kdir, SUMMARIES_FILE), 'utf8');
    await assert.rejects(scanProject(root, kdir), (err: unknown) => err instanceof KnowledgeConfigError && err.reason.includes('invalid JSON'));
    expect(fs.readFileSync(path.join(kdir, SUMMARIES_FILE), 'utf8')).toBe(before);
    expect(fs.existsSync(path.join(kdir, 'summaries.lock'))).toBe(false);
  });

  it('does not follow or discover a nested base inside an excluded folder', async () => {
    makeFile('a.ts');
    makeBase(path.join(root, 'sub'));
    makeBase(path.join(root, 'kept'));
    makeBase(root, { exclude: ['sub'] });
    const result = await scanProject(root, kdir);
    expect(result.subKnowledge.map(r => r.location)).toEqual(['kept']);
    expect(result.activeSubKnowledge.map(r => r.location)).toEqual(['kept']);
  });

  it('keeps a stored ref into an excluded folder but does not report it as active', async () => {
    makeBase(path.join(root, 'sub'));
    makeBase(root, { exclude: ['sub'] }, [{ location: 'sub', knowledgeDir: `sub/${KNOWLEDGE_DIRECTORY}` }]);
    const result = await scanProject(root, kdir);
    expect(result.subKnowledge.map(r => r.location)).toEqual(['sub']);
    expect(result.activeSubKnowledge).toEqual([]);
    expect((await scanKnowledgeTree(root, kdir)).map(s => s.base.projectRoot)).toEqual([root]);
  });
});

describe('discoverSubKnowledge with rules', () => {
  it('skips excluded and ignored folders', () => {
    makeBase(path.join(root, 'subA'));
    makeBase(path.join(root, 'subB'));
    makeBase(path.join(root, 'node_modules', 'pkg'));
    const rules = new PathRules(root, { includes: [], excludes: [path.join(root, 'subB')], ignoredDirs: new Set(['node_modules']) });
    expect(discoverSubKnowledge(root, root, rules).map(r => r.location)).toEqual(['subA']);
  });

  it('finds a base below an ignored dir when ignoredDirs is empty', () => {
    makeBase(path.join(root, 'node_modules', 'pkg'));
    const rules = new PathRules(root, { includes: [], excludes: [], ignoredDirs: new Set() });
    expect(discoverSubKnowledge(root, root, rules).map(r => r.location)).toEqual(['node_modules/pkg']);
  });
});

describe('scanKnowledgeTree with config', () => {
  it('skips a root with invalid config, reports the reason and still scans the children', async () => {
    makeFile('a.ts');
    makeFile('sub/b.ts');
    makeBase(path.join(root, 'sub'));
    makeBase(root, '[]', [{ location: 'sub', knowledgeDir: `sub/${KNOWLEDGE_DIRECTORY}` }]);
    const skipped: { dir: string; err: unknown }[] = [];

    const result = await scanKnowledgeTree(root, kdir, (dir, err) => skipped.push({ dir, err }));

    expect(result.map(s => s.base.projectRoot)).toEqual([path.join(root, 'sub')]);
    expect(defined(result[0]).result.filesToScan).toEqual(['b.ts']);
    expect(skipped).toHaveLength(1);
    expect(defined(skipped[0]).dir).toBe(kdir);
    expect(defined(skipped[0]).err instanceof KnowledgeConfigError).toBe(true);
  });

  it('skips a nested base with invalid config and keeps the root', async () => {
    makeFile('a.ts');
    makeFile('sub/b.ts');
    makeBase(path.join(root, 'sub'), '{ nope');
    makeBase(root, undefined, [{ location: 'sub', knowledgeDir: `sub/${KNOWLEDGE_DIRECTORY}` }]);
    let skippedCount = 0;

    const result = await scanKnowledgeTree(root, kdir, () => { skippedCount++; });

    expect(result.map(s => s.base.projectRoot)).toEqual([root]);
    expect(skippedCount).toBe(1);
  });

  it('interprets each base config relative to its own root', async () => {
    makeFile('gen/g.ts');
    makeFile('sub/gen/h.ts');
    makeFile('sub/keep.ts');
    makeBase(path.join(root, 'sub'), { exclude: ['gen'] });
    makeBase(root, undefined, [{ location: 'sub', knowledgeDir: `sub/${KNOWLEDGE_DIRECTORY}` }]);

    const result = await scanKnowledgeTree(root, kdir);

    expect(result.map(s => s.result.filesToScan.sort())).toEqual([['gen/g.ts'], ['keep.ts']]);
  });
});

describe('scanProject with a junction', () => {
  it('keeps a file reached through a junction into an ignored folder out on every scan', { skip: process.platform !== 'win32' }, async () => {
    makeBase(root);
    makeFile('vendor/shared/x.ts');
    makeFile('a.ts');
    fs.mkdirSync(path.join(root, 'src'));
    fs.symlinkSync(path.join(root, 'vendor', 'shared'), path.join(root, 'src', 'shared'), 'junction');

    expect(await scanned()).toEqual(['a.ts']);
    expect(await scanned()).toEqual(['a.ts']);
    expect(getOrCreateSummaries(kdir, root).files.has(toAbsReal(root, 'vendor/shared/x.ts'))).toBe(false);
  });
});
