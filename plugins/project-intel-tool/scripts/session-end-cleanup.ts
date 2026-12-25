#!/usr/bin/env node
// SessionEnd hook: deletes the batch files a subagent-mode scan left in the knowledge base. Never reports to the model.
import * as path from 'path';
import { removeBatchDirectory } from './lib/batch-files.js';
import { KNOWLEDGE_DIRECTORY } from './types.js';

try {
  removeBatchDirectory(path.join(process.env['CLAUDE_PROJECT_DIR'] ?? process.cwd(), KNOWLEDGE_DIRECTORY));
} catch (err: unknown) {
  process.stderr.write(`[project-intel] batch cleanup failed: ${err instanceof Error ? err.message : String(err)}\n`);
}
process.exit(0);
