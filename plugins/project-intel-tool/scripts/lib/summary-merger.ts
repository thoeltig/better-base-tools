import * as fs from 'fs';
import * as path from 'path';
import type {
  FileSummary,
  FileRole,
  SamplingFileSummary,
  SummariesData,
  SummariesDataStorage} from '../types.js';
import {
  KNOWLEDGE_DIRECTORY,
  ROLE_VALUES,
  SUMMARIES_FILE
} from '../types.js';

export function isSummariesFile(filePath: string): boolean {
  const parts = filePath.split('/').flatMap(p => p.split('\\'));
  const idx = parts.lastIndexOf(KNOWLEDGE_DIRECTORY);
  return idx !== -1 && parts[idx + 1] === SUMMARIES_FILE;
}

/**
 * Absolute path in one canonical spelling: native realpath expands 8.3 short names, fixes case and resolves
 * junctions, so it matches what git reports. A missing path is resolved through its deepest existing ancestor.
 */
export function toAbsReal(base: string, p: string): string {
  const abs = path.resolve(base, p);
  try { return fs.realpathSync.native(abs); } catch { /* missing, resolve the parent */ }
  const parent = path.dirname(abs);
  return parent === abs ? abs : path.join(toAbsReal(parent, '.'), path.basename(abs));
}

export function getOrCreateSummaries(knowledgeDir: string, projectRoot: string): SummariesData {
  const summariesPath = path.join(knowledgeDir, SUMMARIES_FILE);
  if (fs.existsSync(summariesPath)) {
    try {
      const storage = JSON.parse(fs.readFileSync(summariesPath, 'utf8')) as SummariesDataStorage;
      const files = new Map<string, FileSummary>();
      for (const [key, value] of Object.entries(storage.files)) {
        // Only Windows treats `\` as a separator, so a base written there would lose these entries elsewhere
        const absKey = toAbsReal(projectRoot, key.replace(/\\/g, '/'));
        const existing = files.get(absKey);
        if (
          !existing ||
          (existing.deleted && !value.deleted) ||
          (existing.deleted === value.deleted && !!value.lastUpdated && (!existing.lastUpdated || value.lastUpdated > existing.lastUpdated))
        ) {
          files.set(absKey, value);
        }
      }
      return {
        generated: storage.generated,
        files,
        subKnowledge: storage.subKnowledge || [],
      };
    } catch (e) {
      console.error(`[summary-merger] Error reading ${SUMMARIES_FILE}, creating new:`, e);
    }
  }
  return {
    generated: new Date().toISOString(),
    files: new Map<string, FileSummary>(),
    subKnowledge: [],
  };
}

export function writeSummaries(knowledgeDir: string, data: SummariesData, projectRoot: string): void {
  const summariesPath = path.join(knowledgeDir, SUMMARIES_FILE);
  const tempPath = summariesPath + '.tmp';
  const absRoot = toAbsReal(projectRoot, '.');
  const storage: SummariesDataStorage = {
    generated: new Date().toISOString(),
    files: Object.fromEntries(
      [...data.files.entries()]
        .map(([absKey, v]) => [path.relative(absRoot, absKey).replace(/\\/g, '/'), v] as const)
        .filter(([relKey]) => !isSummariesFile(relKey))
        .sort(([a], [b]) => a.localeCompare(b))
    ),
    ...(data.subKnowledge.length > 0 ? { subKnowledge: data.subKnowledge } : {}),
  };
  fs.writeFileSync(tempPath, JSON.stringify(storage, null, 2));
  fs.renameSync(tempPath, summariesPath);
}

export function mergeSamplingResults(knowledgeDir: string, results: SamplingFileSummary[], projectRoot: string): SummariesData {
  const summaries = getOrCreateSummaries(knowledgeDir, projectRoot);
  for (const result of results) {
    const absPath = toAbsReal(projectRoot, result.path);
    const { role: existingRole, ...existing } = summaries.files.get(absPath) || {};
    const { role: rawRole, ...restResult } = result;
    const validRole = ROLE_VALUES.includes(rawRole as FileRole) ? rawRole as FileRole : undefined;
    const entry: FileSummary = {
      ...existing,
      ...restResult,
      deleted: false,
      lastUpdated: new Date().toISOString()
    };

    if(validRole) entry.role = validRole;
    
    // Baselines of an older version or file type must not survive; 0 is a valid baseline (empty file)
    delete entry.sizeCharsWhenAnalysed;
    delete entry.lineCountWhenAnalysed;
    delete entry.sizeBytesWhenAnalysed;
    const newSizeChars = result.sizeChars ?? existing.sizeChars;
    if(newSizeChars !== undefined) entry.sizeCharsWhenAnalysed = newSizeChars;
    const newLineCount = result.lineCount ?? existing.lineCount;
    if(newLineCount !== undefined) entry.lineCountWhenAnalysed = newLineCount;
    if(existing.sizeBytes !== undefined) entry.sizeBytesWhenAnalysed = existing.sizeBytes;

    delete entry.analysisDelta;
    summaries.files.set(absPath, entry);
  }
  writeSummaries(knowledgeDir, summaries, projectRoot);
  return summaries;
}

export function markFilesAsDeleted(filePaths: string[], summaries: SummariesData, knowledgeDir: string, projectRoot: string): void {
  for (const filePath of filePaths) {
    const existing = summaries.files.get(filePath);
    if (existing) {
      summaries.files.set(filePath, { ...existing, deleted: true });
    }
  }
  writeSummaries(knowledgeDir, summaries, projectRoot);
}
