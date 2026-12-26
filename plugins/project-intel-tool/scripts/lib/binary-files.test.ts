import { describe, it, before, after } from 'node:test';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defined, expect } from '../tests/helpers/expect.js';
import { buildFileMap } from './file-map.js';
import { runSampling, writeBatchFiles } from './sampler.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp';

// The marker inside the image bytes proves binary content never reaches refs or the batch file.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('\0see docs/guide.md MARKER\0')]);

let root: string;

before(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pit-binary-')));
  writeFileSync(join(root, 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(root, 'logo.png'), PNG);
  writeFileSync(join(root, 'spec.pdf'), '%PDF-1.7\n');
});
after(() => { rmSync(root, { recursive: true, force: true }); });

describe('binary files in scan', () => {
  it('buildFileMap does not parse binaries', () => {
    const map = buildFileMap(['a.ts', 'logo.png'], root, ['a.ts', 'logo.png', 'docs/guide.md']);
    expect(map.get('logo.png')).toEqual({ imports: {}, exports: [], refs: [], sizeBytes: PNG.length });
    expect(defined(map.get('a.ts')).exports).toEqual(['a']);
  });

  it('buildFileMap stores no size for unreadable files', () => {
    expect(buildFileMap(['missing.ts'], root).get('missing.ts')).toEqual({ imports: {}, exports: [], refs: [] });
  });

  it('batch file lists binaries without content in a trailing section', () => {
    const batch = { files: ['a.ts', 'logo.png', 'spec.pdf'], fileRefs: {}, contextFiles: [], estimatedTokens: 0 };
    const [file] = writeBatchFiles([batch], join(root, '.knowledge'), root);
    const text = readFileSync(defined(file), 'utf-8');
    expect(text).toContain('<file path="a.ts">\nexport const a = 1;\n</file>');
    expect(text).toContain('--- Files without text content ---\nContent not included. Read each file with a tool');
    expect(text).toContain(`<file path="logo.png" type="image/png" bytes="${PNG.length}"/>`);
    expect(text).toContain('<file path="spec.pdf" type="pdf" bytes="9"/>');
    expect(text).not.toContain('MARKER');
    expect(text.indexOf('--- Files without text content ---')).toBeGreaterThan(text.indexOf('<file path="a.ts">'));
  });

  it('batch of only binaries is still written', () => {
    const batch = { files: ['logo.png'], fileRefs: {}, contextFiles: [], estimatedTokens: 0 };
    const [file] = writeBatchFiles([batch], join(root, '.knowledge'), root);
    expect(readFileSync(defined(file), 'utf-8')).toContain('<file path="logo.png" type="image/png"');
  });
});

describe('binary files in sampling mode', () => {
  it('tells the sampled model to summarise binaries from path and type only', async () => {
    const prompts: string[] = [];
    const server = {
      server: {
        request: (req: { params: { messages: { content: { text: string } }[] } }) => {
          prompts.push(defined(req.params.messages[0]).content.text);
          return Promise.resolve({ results: [] });
        },
      },
    } as unknown as McpServer;
    const batch = { files: ['a.ts', 'logo.png'], fileRefs: {}, contextFiles: [], estimatedTokens: 0 };
    await runSampling([batch], server, () => undefined, root, new AbortController().signal);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('--- Files without text content ---\nContent not included. Summarise each file from its path and type only.');
    expect(prompts[0]).not.toContain('Read each file with a tool');
  });
});
