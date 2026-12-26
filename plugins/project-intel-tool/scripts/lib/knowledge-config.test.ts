import { describe, it, beforeEach, afterEach } from 'node:test';
import { expect } from '../tests/helpers/expect.js';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadKnowledgeConfig, KnowledgeConfigError, DEFAULT_IGNORED_DIRS } from './knowledge-config.js';
import { toAbsReal } from './summary-merger.js';
import { CONFIG_FILE, KNOWLEDGE_DIRECTORY } from '../types.js';

let root: string;
let kdir: string;

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-cfg-')));
  kdir = path.join(root, KNOWLEDGE_DIRECTORY);
  fs.mkdirSync(kdir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function writeConfig(content: unknown): void {
  fs.writeFileSync(path.join(kdir, CONFIG_FILE), typeof content === 'string' ? content : JSON.stringify(content));
}

function expectConfigError(reason: RegExp): void {
  assert.throws(
    () => loadKnowledgeConfig(kdir, root),
    (err: unknown) => {
      assert.ok(err instanceof KnowledgeConfigError, `expected KnowledgeConfigError, got ${String(err)}`);
      assert.equal(err.configFile, path.join(kdir, CONFIG_FILE));
      assert.match(err.reason, reason);
      assert.match(err.message, reason);
      return true;
    }
  );
}

describe('loadKnowledgeConfig', () => {
  it('returns the defaults when the file is missing and does not create it', () => {
    const config = loadKnowledgeConfig(kdir, root);
    expect(config.include).toEqual([]);
    expect(config.exclude).toEqual([]);
    expect([...config.ignoredDirs].sort()).toEqual([...DEFAULT_IGNORED_DIRS].sort());
    expect(config.warnings).toEqual([]);
    expect(fs.existsSync(path.join(kdir, CONFIG_FILE))).toBe(false);
  });

  it('returns the defaults when the knowledge dir does not exist', () => {
    const config = loadKnowledgeConfig(path.join(root, 'nope', KNOWLEDGE_DIRECTORY), root);
    expect(config.include).toEqual([]);
  });

  it('resolves include and exclude against the base root', () => {
    writeConfig({ include: ['src/keep', 'a.ts'], exclude: ['src/generated'] });
    const config = loadKnowledgeConfig(kdir, root);
    expect(config.include).toEqual([toAbsReal(root, 'src/keep'), toAbsReal(root, 'a.ts')]);
    expect(config.exclude).toEqual([toAbsReal(root, 'src/generated')]);
    expect(config.warnings).toEqual([]);
  });

  it('accepts backslash separators', () => {
    writeConfig({ include: ['src\\keep'], exclude: ['src\\gen\\deep'] });
    const config = loadKnowledgeConfig(kdir, root);
    expect(config.include).toEqual([toAbsReal(root, 'src/keep')]);
    expect(config.exclude).toEqual([toAbsReal(root, 'src/gen/deep')]);
  });

  it('accepts a leading BOM', () => {
    writeConfig('\uFEFF' + JSON.stringify({ exclude: ['gen'] }));
    expect(loadKnowledgeConfig(kdir, root).exclude).toEqual([toAbsReal(root, 'gen')]);
  });

  it('replaces the default ignored dirs when ignoredDirs is present, also when empty', () => {
    writeConfig({ ignoredDirs: ['docs'] });
    expect([...loadKnowledgeConfig(kdir, root).ignoredDirs]).toEqual(['docs']);
    writeConfig({ ignoredDirs: [] });
    expect([...loadKnowledgeConfig(kdir, root).ignoredDirs]).toEqual([]);
  });

  it('keeps the default ignored dirs when only include is present', () => {
    writeConfig({ include: ['a'] });
    expect(loadKnowledgeConfig(kdir, root).ignoredDirs.has('node_modules')).toBe(true);
  });

  it('drops a path outside the base root with a warning and keeps the others', () => {
    writeConfig({ include: ['../elsewhere', 'inside'], exclude: ['..\\other'] });
    const config = loadKnowledgeConfig(kdir, root);
    expect(config.include).toEqual([toAbsReal(root, 'inside')]);
    expect(config.exclude).toEqual([]);
    expect(config.warnings).toHaveLength(2);
    expect(config.warnings[0]).toMatch(/include.*\.\.\/elsewhere.*outside/);
    expect(config.warnings[1]).toMatch(/exclude.*other.*outside/);
  });

  it('warns about an unknown key and still reads the known ones', () => {
    writeConfig({ exclude: ['gen'], excludes: ['typo'] });
    const config = loadKnowledgeConfig(kdir, root);
    expect(config.exclude).toEqual([toAbsReal(root, 'gen')]);
    expect(config.warnings).toHaveLength(1);
    expect(config.warnings[0]).toContain('excludes');
  });

  it('rejects invalid JSON', () => {
    writeConfig('{ nope');
    expectConfigError(/invalid JSON/);
  });

  it('rejects a root that is not an object', () => {
    writeConfig('["a"]');
    expectConfigError(/JSON object/);
    writeConfig('null');
    expectConfigError(/JSON object/);
  });

  it('rejects a key that is not an array', () => {
    writeConfig({ include: 'src' });
    expectConfigError(/include.*array/);
  });

  it('rejects an empty or non-string entry', () => {
    writeConfig({ exclude: ['ok', ''] });
    expectConfigError(/exclude\[1\].*non-empty string/);
    writeConfig({ ignoredDirs: [3] });
    expectConfigError(/ignoredDirs\[0\].*non-empty string/);
  });
});
