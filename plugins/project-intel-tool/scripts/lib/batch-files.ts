import * as fs from 'fs';
import * as path from 'path';
import { BATCHES_DIRECTORY } from '../types.js';

/** Deletes the folder of subagent-mode batch files, which hold full copies of source files. No-op when it does not exist. */
export function removeBatchDirectory(knowledgeDir: string): void {
  fs.rmSync(path.join(knowledgeDir, BATCHES_DIRECTORY), { recursive: true, force: true });
}
