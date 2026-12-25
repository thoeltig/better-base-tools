#!/usr/bin/env node
// Stop hook: refreshes structural data (imports, exports, sizes) of changed files. Never reports to the model.
import { findKnowledgeDir } from './lib/project-scanner.js';
import { scanKnowledgeTree } from './lib/knowledge-tree.js';
import { getHookScanConfig } from './lib/config.js';

async function main(): Promise<void> {
  const cwd = process.cwd();
  const knowledgeDir = findKnowledgeDir(cwd);
  if (!knowledgeDir) return;
  await scanKnowledgeTree(cwd, knowledgeDir, getHookScanConfig(), (dir, err) => {
    process.stderr.write(`[project-intel] structure refresh skipped ${dir}: ${err instanceof Error ? err.message : String(err)}\n`);
  });
}

main()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    process.stderr.write(`[project-intel] structure refresh failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(0);
  });
