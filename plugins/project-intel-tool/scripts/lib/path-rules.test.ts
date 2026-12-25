import { describe, it } from 'node:test';
import { expect } from '../tests/helpers/expect.js';
import * as path from 'path';
import * as os from 'os';
import { PathRules } from './path-rules.js';

const root = path.join(os.tmpdir(), 'pi-rules-root');
const at = (rel: string): string => path.join(root, rel);
const DEFAULTS = new Set(['node_modules', 'dist']);

function rules(opts: { include?: string[]; exclude?: string[]; ignored?: Set<string>; hard?: string[] }): PathRules {
  const built = new PathRules(root, {
    includes: (opts.include ?? []).map(at),
    excludes: (opts.exclude ?? []).map(at),
    ignoredDirs: opts.ignored ?? DEFAULTS,
  });
  return opts.hard ? built.withHardExcludes(opts.hard.map(at)) : built;
}

describe('PathRules.isExcluded', () => {
  it('matches ignored dir names case-insensitively on Windows', { skip: process.platform !== 'win32' }, () => {
    const r = rules({ ignored: new Set(['Generated']) });
    expect(r.isExcluded(at('generated/a.ts'))).toBe(true);
    expect(r.isExcluded(at('src/GENERATED/a.ts'))).toBe(true);
  });

  it('excludes nothing without rules and ignores default dirs at any depth', () => {
    const r = rules({});
    expect(r.isExcluded(at('src/a.ts'))).toBe(false);
    expect(r.isExcluded(at('node_modules/x/a.js'))).toBe(true);
    expect(r.isExcluded(at('src/dist'))).toBe(true);
  });

  it('excludes the folder and everything below it', () => {
    const r = rules({ exclude: ['gen'] });
    expect(r.isExcluded(at('gen'))).toBe(true);
    expect(r.isExcluded(at('gen/deep/a.ts'))).toBe(true);
    expect(r.isExcluded(at('genx/a.ts'))).toBe(false);
  });

  it('lets an include inside an excluded folder win, a file include contains only itself', () => {
    const r = rules({ exclude: ['gen'], include: ['gen/keep', 'gen/one.ts'] });
    expect(r.isExcluded(at('gen/keep/a.ts'))).toBe(false);
    expect(r.isExcluded(at('gen/one.ts'))).toBe(false);
    expect(r.isExcluded(at('gen/other.ts'))).toBe(true);
  });

  it('lets a deeper exclude win inside an include', () => {
    const r = rules({ exclude: ['docs', 'docs/api/internal'], include: ['docs/api'] });
    expect(r.isExcluded(at('docs/api/x.ts'))).toBe(false);
    expect(r.isExcluded(at('docs/api/internal/y.ts'))).toBe(true);
    expect(r.isExcluded(at('docs/z.ts'))).toBe(true);
  });

  it('lets the include win on a tie', () => {
    const r = rules({ exclude: ['gen'], include: ['gen'] });
    expect(r.isExcluded(at('gen/a.ts'))).toBe(false);
  });

  it('applies ignored dirs only below the deepest include', () => {
    const r = rules({ include: ['node_modules/pkg', 'tools'] });
    expect(r.isExcluded(at('node_modules/pkg/a.js'))).toBe(false);
    expect(r.isExcluded(at('node_modules/other/a.js'))).toBe(true);
    expect(r.isExcluded(at('node_modules/pkg/dist/a.js'))).toBe(true);
    expect(r.isExcluded(at('tools/a.ts'))).toBe(false);
    expect(r.isExcluded(at('tools/node_modules/a.js'))).toBe(true);
  });

  it('ignores nothing when the ignored set is empty', () => {
    expect(rules({ ignored: new Set() }).isExcluded(at('node_modules/a.js'))).toBe(false);
  });

  it('always ignores .git and .knowledge segments, even below an include', () => {
    const r = rules({ include: ['.git/hooks'], ignored: new Set() });
    expect(r.isExcluded(at('.git/hooks/a'))).toBe(true);
    expect(r.isExcluded(at('sub/.knowledge/summaries.json'))).toBe(true);
  });

  it('hard excludes cannot be pierced by an include', () => {
    const r = rules({ include: ['sub/x'], hard: ['sub'] });
    expect(r.isExcluded(at('sub/x/a.ts'))).toBe(true);
  });

  it('never excludes a path outside the root', () => {
    expect(rules({ exclude: ['.'] }).isExcluded(path.join(root, '..', 'elsewhere', 'a.ts'))).toBe(false);
  });
});

describe('PathRules.shouldDescend', () => {
  it('descends into an excluded folder that has an include inside, not into other excluded folders', () => {
    const r = rules({ exclude: ['gen', 'other'], include: ['gen/keep/a.ts'] });
    expect(r.shouldDescend(at('gen'))).toBe(true);
    expect(r.shouldDescend(at('gen/keep'))).toBe(true);
    expect(r.shouldDescend(at('gen/skip'))).toBe(false);
    expect(r.shouldDescend(at('other'))).toBe(false);
    expect(r.shouldDescend(at('src'))).toBe(true);
  });

  it('descends into an ignored dir that has an include inside', () => {
    const r = rules({ include: ['node_modules/pkg'] });
    expect(r.shouldDescend(at('node_modules'))).toBe(true);
    expect(r.shouldDescend(at('dist'))).toBe(false);
  });
});
