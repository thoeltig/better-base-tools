import { describe, it, beforeEach, afterEach } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defined, expect } from '../tests/helpers/expect.js';
import { removeBatchDirectory } from './batch-files.js';
import { writeBatchFiles } from './sampler.js';
import { BATCHES_DIRECTORY, SUMMARIES_FILE } from '../types.js';

let root: string;
let knowledgeDir: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pit-batches-')));
  knowledgeDir = join(root, '.knowledge');
  mkdirSync(knowledgeDir);
  writeFileSync(join(root, 'a.ts'), 'export const a = 1;\n');
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('removeBatchDirectory', () => {
  it('deletes the batch folder with all its files', () => {
    const batchDir = join(knowledgeDir, BATCHES_DIRECTORY);
    mkdirSync(batchDir);
    writeFileSync(join(batchDir, 'batch-0.txt'), 'x');
    writeFileSync(join(batchDir, 'other.txt'), 'x');
    removeBatchDirectory(knowledgeDir);
    expect(existsSync(batchDir)).toBe(false);
  });

  it('keeps the rest of the knowledge base', () => {
    writeFileSync(join(knowledgeDir, SUMMARIES_FILE), '{}');
    mkdirSync(join(knowledgeDir, BATCHES_DIRECTORY));
    removeBatchDirectory(knowledgeDir);
    expect(existsSync(join(knowledgeDir, SUMMARIES_FILE))).toBe(true);
  });

  it('does nothing when the batch folder or knowledge base is missing', () => {
    expect(() => { removeBatchDirectory(knowledgeDir); }).not.toThrow();
    expect(() => { removeBatchDirectory(join(root, 'missing')); }).not.toThrow();
  });

  it('writeBatchFiles recreates the folder after removal', () => {
    const batch = { files: ['a.ts'], fileRefs: {}, contextFiles: [], estimatedTokens: 0 };
    writeBatchFiles([batch, batch], knowledgeDir, root);
    removeBatchDirectory(knowledgeDir);
    const files = writeBatchFiles([batch], knowledgeDir, root);
    expect(files).toHaveLength(1);
    expect(existsSync(defined(files[0]))).toBe(true);
    expect(existsSync(join(knowledgeDir, BATCHES_DIRECTORY, 'batch-1.txt'))).toBe(false);
  });
});
