import * as fs from 'fs';
import * as path from 'path';
import { execSync } from 'child_process';
import { getOrCreateSummaries, writeSummaries, markFilesAsDeleted, isSummariesFile, toAbsReal } from './summary-merger.js';
import type { FileSummary, SubKnowledgeRef, SummariesData } from '../types.js';
import { KNOWLEDGE_DIRECTORY, SUMMARIES_FILE } from '../types.js';
import { buildFileMap } from './file-map.js';
import type { FileRefs } from './file-map.js';
import { acquireLockWithWait, releaseLock } from './lock.js';
import { loadKnowledgeConfig } from './knowledge-config.js';
import { PathRules } from './path-rules.js';

const SCAN_LOCK_TIMEOUT_MS = 10_000;

const signed = (n: number): string => `${n >= 0 ? '+' : ''}${n}`;

/** Size drift since the last analysis, in bytes for non-text files; undefined when unchanged, unreadable or without baseline. */
function analysisDeltaOf(fm: FileRefs, analysed: FileSummary): string | undefined {
  const { sizeCharsWhenAnalysed: charsBefore, lineCountWhenAnalysed: linesBefore, sizeBytesWhenAnalysed: bytesBefore } = analysed;
  if (fm.sizeBytes !== undefined) {
    if (bytesBefore !== undefined) {
      const deltaBytes = fm.sizeBytes - bytesBefore;
      return deltaBytes !== 0 ? `${signed(deltaBytes)} bytes` : undefined;
    }
    // A 0/0 text baseline is how binaries were stored before sizeBytes existed
    const wasText = charsBefore !== undefined && linesBefore !== undefined && (charsBefore > 0 || linesBefore > 0);
    return wasText ? 'now binary' : undefined;
  }
  if (fm.sizeChars === undefined) return undefined;
  if (charsBefore === undefined || linesBefore === undefined) return bytesBefore !== undefined ? 'now text' : undefined;
  const deltaLines = fm.lineCount - linesBefore;
  const deltaChars = fm.sizeChars - charsBefore;
  if (deltaLines === 0 && deltaChars === 0) return undefined;
  return `${signed(deltaLines)} lines ${signed(deltaChars)} chars`;
}

/**
 * Gives unchanged binaries stored as 0 chars and 0 lines (before sizeBytes existed) their byte size, and the same
 * size as analysed baseline since the content did not change. Changed files are skipped; the regular scan handles them.
 */
function migrateLegacyBinarySizes(summaries: SummariesData, skipAbs: Set<string>, location: string, projectRoot: string): boolean {
  const candidates = [...summaries.files.entries()]
    .filter(([abs, v]) => !skipAbs.has(abs) && isWithinDir(abs, location) && !v.deleted
      && v.sizeChars === 0 && v.lineCount === 0 && v.sizeBytes === undefined && fs.existsSync(abs))
    .map(([abs, summary]) => ({ abs, rel: toRelative(abs, projectRoot), summary }));
  if (candidates.length === 0) return false;
  const fileMap = buildFileMap(candidates.map(c => c.rel), projectRoot);
  let migrated = false;
  candidates.forEach(({ abs, rel, summary }) => {
    const sizeBytes = fileMap.get(rel)?.sizeBytes;
    if (sizeBytes === undefined) return; // empty or unreadable text file, nothing to migrate
    const { sizeChars: _sc, lineCount: _lc, sizeCharsWhenAnalysed: _sca, lineCountWhenAnalysed: _lca, ...rest } = summary;
    const entry: FileSummary = { ...rest, sizeBytes };
    if (rest.summary) entry.sizeBytesWhenAnalysed = sizeBytes;
    summaries.files.set(abs, entry);
    migrated = true;
  });
  return migrated;
}

/** Entry with structure and size of the current content only; values of an older version are never kept. */
function withCurrentStructure(existing: FileSummary, fm: FileRefs, refs: string[]): FileSummary {
  const { exports: _e, imports: _i, refs: _r, sizeChars: _sc, lineCount: _lc, sizeBytes: _sb, ...rest } = existing;
  const entry: FileSummary = { ...rest, deleted: false };
  if (fm.exports.length > 0) entry.exports = fm.exports;
  if (Object.keys(fm.imports).length > 0) entry.imports = fm.imports;
  if (refs.length > 0) entry.refs = refs;
  if (fm.sizeChars !== undefined) {
    entry.sizeChars = fm.sizeChars;
    entry.lineCount = fm.lineCount;
  }
  if (fm.sizeBytes !== undefined) entry.sizeBytes = fm.sizeBytes;
  return entry;
}

/** The summaries lock of a knowledge base is held by another process past the wait limit. */
export class ScanLockTimeoutError extends Error {
  constructor(readonly knowledgeDir: string, readonly timeoutMs: number) {
    super(`Summaries lock in ${knowledgeDir} not released within ${timeoutMs}ms`);
    this.name = 'ScanLockTimeoutError';
  }
}

export interface ScanResult {
  filesToScan: string[];
  subKnowledge: SubKnowledgeRef[];
  /** Stored and detected refs the parent config does not hide; the ones a tree scan may follow. */
  activeSubKnowledge: SubKnowledgeRef[];
  /** Problems of the base config that did not stop the scan. */
  warnings: string[];
  projectStats: {
    knowledgeDir: string;
    totalFilesInKnowledge: number;
    numberOfFilesToScan: number;
    changedFilesCount: number;
    unanalyzedFilesCount: number;
    extensionCountsOfFilesToScan: Record<string, number>;
  };
}

interface Files {
  new: string[];
  modified: string[];
  deleted: string[];
}

export function isWithinDir(filePath: string, dir: string): boolean {
  const rel = path.relative(dir, filePath);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isPathExcluded(absPath: string, excludeAbsPaths: string[]): boolean {
  return excludeAbsPaths.some(excl => isWithinDir(absPath, excl));
}

// Git must run where the scanned folder lives: a nested repo or non-repo folder differs from the process cwd.
function gitCwdOf(location: string): string {
  try { return fs.statSync(location).isDirectory() ? location : path.dirname(location); }
  catch { return path.dirname(location); }
}

function isGitRepository(cwd: string): boolean {
  try { execSync('git rev-parse --git-dir', { stdio: 'ignore', cwd }); return true; }
  catch { return false; }
}

function getGitRoot(cwd: string): string {
  return execSync('git rev-parse --show-toplevel', { encoding: 'utf-8', cwd }).trim();
}

function toRelative(absPath: string, projectRoot: string): string {
  return path.relative(toAbsReal(projectRoot, '.'), absPath).replace(/\\/g, '/');
}

function getSummaryFileMap(summaries: SummariesData): Map<string, Date> {
  const map = new Map<string, Date>();
  summaries.files.forEach((val, key) => {
    if (!val.deleted) map.set(key, val.lastUpdated ? new Date(val.lastUpdated) : new Date());
  });
  return map;
}

function getFilesFromGit(location: string, summaries: SummariesData, projectRoot: string, rules: PathRules): Files {
  const files: Files = { new: [], modified: [], deleted: [] };
  const cwd = gitCwdOf(location);
  try {
    const gitRoot = getGitRoot(cwd);
    const gitLocation = location.replace(/\\/g, '/');
    const tracked = execSync(`git -c core.quotepath=false ls-files --full-name -- "${gitLocation}"`, { encoding: 'utf-8', cwd })
      .trim().split('\n').filter(Boolean)
      .map(f => toAbsReal(projectRoot, path.resolve(gitRoot, f)))
      .filter(absPath => !rules.isExcluded(absPath));

    const summaryMap = getSummaryFileMap(summaries);
    if (summaryMap.size === 0) {
      files.new.push(...tracked);
      return files;
    }

    let since = new Date();
    summaryMap.forEach(d => { if (d < since) since = d; });

    const output = execSync(
      `git -c core.quotepath=false log --format=%ai --name-only --since="${since.toISOString()}" -- "${gitLocation}"`,
      { encoding: 'utf-8', cwd }
    );

    const modifiedMap = new Map<string, Date>();
    let currentDate: Date | null = null;
    for (const line of output.trim().split('\n')) {
      if (!line) continue;
      if (/^\d{4}-\d{2}-\d{2}/.exec(line)) {
        currentDate = new Date(line);
      } else if (currentDate) {
        const absPath = toAbsReal(projectRoot, path.resolve(gitRoot, line));
        if (rules.isExcluded(absPath)) continue;
        const lastUpdated = summaryMap.get(absPath);
        if ((!lastUpdated || lastUpdated < currentDate) && !modifiedMap.has(absPath) && fs.existsSync(absPath)) {
          modifiedMap.set(absPath, currentDate);
        }
      }
    }

    const trackedSet = new Set(tracked);
    tracked.forEach(absPath => { if (!summaryMap.has(absPath)) files.new.push(absPath); });

    summaryMap.forEach((_, absPath) => {
      if (isWithinDir(absPath, location) && !trackedSet.has(absPath) && !fs.existsSync(absPath)) {
        files.deleted.push(absPath);
      }
    });

    files.modified.push(...modifiedMap.keys());
    return files;
  } catch {
    return files;
  }
}

function scanDirRecursive(
  dir: string,
  filePaths: Map<string, Date>,
  projectRoot: string,
  rules: PathRules
): void {
  try {
    for (const entry of fs.readdirSync(dir)) {
      const fullPath = path.join(dir, entry);
      if (!rules.shouldDescend(fullPath)) continue;
      const stat = fs.statSync(fullPath);
      if (stat.isDirectory()) {
        scanDirRecursive(fullPath, filePaths, projectRoot, rules);
      } else if (stat.isFile()) {
        const realPath = toAbsReal(projectRoot, fullPath);
        // Keys are real paths (junctions resolved) and the stray-entry check tests those, so both must pass
        if (!rules.isExcluded(fullPath) && !rules.isExcluded(realPath)) filePaths.set(realPath, stat.mtime);
      }
    }
  } catch { /* unreadable or just deleted, keep the files found so far */ }
}

/** Files below a folder, or the file itself when the scan target is a single included file. */
function collectFsFiles(target: string, projectRoot: string, rules: PathRules): Map<string, Date> {
  const found = new Map<string, Date>();
  const stat = fs.statSync(target);
  if (stat.isFile()) {
    if (!rules.isExcluded(target)) found.set(toAbsReal(projectRoot, target), stat.mtime);
  } else {
    scanDirRecursive(target, found, projectRoot, rules);
  }
  return found;
}

// Finds nested `.knowledge` dirs without descending into them; used to keep sub-projects' files
// out of the parent scan and to let query aggregate sub-knowledge before any top-level scan exists.
// A folder the rules exclude hides the bases below it.
export function discoverSubKnowledge(
  location: string,
  projectRoot: string,
  rules: PathRules = PathRules.defaults(projectRoot)
): SubKnowledgeRef[] {
  const refs: SubKnowledgeRef[] = [];
  const walk = (dir: string): void => {
    let entries: string[];
    try { entries = fs.readdirSync(dir); } catch { return; }
    for (const entry of entries) {
      if (entry === KNOWLEDGE_DIRECTORY) continue;
      const fullPath = path.join(dir, entry);
      if (!rules.shouldDescend(fullPath)) continue;
      let stat: fs.Stats;
      try { stat = fs.statSync(fullPath); } catch { continue; }
      if (!stat.isDirectory()) continue;
      if (fs.existsSync(path.join(fullPath, KNOWLEDGE_DIRECTORY, SUMMARIES_FILE))) {
        if (rules.isExcluded(fullPath)) continue;
        refs.push({
          location: toRelative(fullPath, projectRoot),
          knowledgeDir: toRelative(path.join(fullPath, KNOWLEDGE_DIRECTORY), projectRoot),
        });
        continue;
      }
      walk(fullPath);
    }
  };
  walk(location);
  return refs;
}

function getFilesFromFileSystem(
  location: string,
  summaries: SummariesData,
  projectRoot: string,
  rules: PathRules
): Files {
  const files: Files = { new: [], modified: [], deleted: [] };
  try {
    const fsFiles = collectFsFiles(location, projectRoot, rules);

    const summaryMap = getSummaryFileMap(summaries);
    if (summaryMap.size === 0) {
      fsFiles.forEach((_, absPath) => files.new.push(absPath));
      return files;
    }

    fsFiles.forEach((mtime, absPath) => {
      const lastDate = summaryMap.get(absPath);
      if (!lastDate) files.new.push(absPath);
      else if (mtime > lastDate) files.modified.push(absPath);
    });

    const fsAbsSet = new Set(fsFiles.keys());
    summaryMap.forEach((_, absPath) => {
      if (isWithinDir(absPath, location) && !fsAbsSet.has(absPath)) {
        files.deleted.push(absPath);
      }
    });
    return files;
  } catch {
    return files;
  }
}

/** Outermost knowledge base strictly between projectRoot and location (inclusive), which discoverSubKnowledge cannot see. */
function enclosingSubKnowledge(location: string, projectRoot: string): SubKnowledgeRef | undefined {
  let found: string | undefined;
  for (let dir = location; isWithinDir(dir, projectRoot) && path.relative(projectRoot, dir) !== ''; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, KNOWLEDGE_DIRECTORY, SUMMARIES_FILE))) found = dir;
  }
  if (!found) return undefined;
  return { location: toRelative(found, projectRoot), knowledgeDir: toRelative(path.join(found, KNOWLEDGE_DIRECTORY), projectRoot) };
}

export function findKnowledgeDir(location: string): string | undefined {
  const candidate = path.join(location, KNOWLEDGE_DIRECTORY);
  if (fs.existsSync(path.join(candidate, SUMMARIES_FILE))) {
    return toAbsReal(location, candidate);
  }
  return undefined;
}

// Recursively walks stored subKnowledge refs (mirrors query-engine's aggregation) to report how
// much knowledge exists in nested sub-projects, so callers know whether querying is worthwhile
// even when the current directory has no summaries of its own.
export function aggregateSubKnowledgeStats(refs: SubKnowledgeRef[], projectRoot: string): { knowledgeBaseCount: number; totalEntries: number } {
  let knowledgeBaseCount = 0;
  let totalEntries = 0;
  const visited = new Set<string>();

  const walk = (currentRefs: SubKnowledgeRef[], parentRoot: string): void => {
    for (const ref of currentRefs) {
      const childDir = path.resolve(parentRoot, ref.knowledgeDir);
      if (visited.has(childDir) || !fs.existsSync(childDir)) continue;
      visited.add(childDir);
      const childProjectRoot = path.dirname(childDir);
      const summaries = getOrCreateSummaries(childDir, childProjectRoot);
      knowledgeBaseCount++;
      totalEntries += [...summaries.files.values()].filter(f => !f.deleted).length;
      walk(summaries.subKnowledge, childProjectRoot);
    }
  };

  walk(refs, projectRoot);
  return { knowledgeBaseCount, totalEntries };
}

// Holds the summaries lock across the whole read-modify-write so parallel sessions, hooks and
// submit_analysis cannot overwrite each other's changes. Rejects with ScanLockTimeoutError when the lock is not
// free in time and with KnowledgeConfigError when the base's config.json is unusable.
export async function scanProject(
  location: string,
  knowledgeDir: string,
  lockTimeoutMs: number = SCAN_LOCK_TIMEOUT_MS
): Promise<ScanResult> {
  if (!fs.existsSync(knowledgeDir)) return scanProjectUnlocked(location, knowledgeDir);
  if (!await acquireLockWithWait(knowledgeDir, lockTimeoutMs)) {
    throw new ScanLockTimeoutError(knowledgeDir, lockTimeoutMs);
  }
  try {
    return scanProjectUnlocked(location, knowledgeDir);
  } finally {
    releaseLock(knowledgeDir);
  }
}

/** Sub-projects whose own knowledge base exists; a ref whose summaries file is gone belongs to the parent again. */
function ownedSubProjectPaths(refs: SubKnowledgeRef[], projectRoot: string): string[] {
  return refs
    .filter(r => fs.existsSync(path.join(path.resolve(projectRoot, r.knowledgeDir), SUMMARIES_FILE)))
    .map(r => path.resolve(projectRoot, r.location));
}

/** Where the scan location and an included path overlap; undefined when they are disjoint. */
function includeScanTarget(include: string, location: string): string | undefined {
  if (isWithinDir(include, location)) return include;
  return isWithinDir(location, include) ? location : undefined;
}

function collectFiles(location: string, summaries: SummariesData, projectRoot: string, rules: PathRules, includeAbsPaths: string[]): Files {
  if (!isGitRepository(gitCwdOf(location))) return getFilesFromFileSystem(location, summaries, projectRoot, rules);
  const files = getFilesFromGit(location, summaries, projectRoot, rules);
  // Git lists tracked files only; walk the included paths to pick up untracked and gitignored ones
  for (const include of includeAbsPaths) {
    const target = includeScanTarget(include, location);
    if (!target || !fs.existsSync(target)) continue;
    const inclFiles = getFilesFromFileSystem(target, summaries, projectRoot, rules);
    files.new.push(...inclFiles.new);
    files.modified.push(...inclFiles.modified);
    files.deleted.push(...inclFiles.deleted);
  }
  return files;
}

function emptyScanResult(knowledgeDir: string, summaries: SummariesData, active: SubKnowledgeRef[], warnings: string[]): ScanResult {
  return {
    filesToScan: [],
    subKnowledge: summaries.subKnowledge,
    activeSubKnowledge: active,
    warnings,
    projectStats: { knowledgeDir, totalFilesInKnowledge: summaries.files.size, numberOfFilesToScan: 0, changedFilesCount: 0, unanalyzedFilesCount: 0, extensionCountsOfFilesToScan: {} },
  };
}

/** Refs found around the scan location that the stored list does not know yet; stored refs come first. */
function mergeBoundaryRefs(stored: SubKnowledgeRef[], resolvedLocation: string, projectRoot: string, rules: PathRules): SubKnowledgeRef[] {
  const merged = [...stored];
  const enclosingRef = enclosingSubKnowledge(fs.statSync(resolvedLocation).isDirectory() ? resolvedLocation : path.dirname(resolvedLocation), projectRoot);
  const known = new Set(merged.map(r => r.knowledgeDir));
  for (const ref of [...(enclosingRef ? [enclosingRef] : []), ...discoverSubKnowledge(resolvedLocation, projectRoot, rules)]) {
    if (known.has(ref.knowledgeDir)) continue;
    merged.push(ref);
    known.add(ref.knowledgeDir);
  }
  return merged;
}

function scanProjectUnlocked(location: string, knowledgeDir: string): ScanResult {
  const projectRoot = toAbsReal(path.dirname(knowledgeDir), '.');
  const config = loadKnowledgeConfig(knowledgeDir, projectRoot);
  const configRules = new PathRules(
    projectRoot,
    { includes: config.include, excludes: config.exclude, ignoredDirs: config.ignoredDirs },
    [path.join(projectRoot, path.basename(knowledgeDir))]
  );
  const summaries = getOrCreateSummaries(knowledgeDir, projectRoot);
  const resolvedLocation = toAbsReal(location, '.');
  const isFollowable = (r: SubKnowledgeRef): boolean => !configRules.isExcluded(path.resolve(projectRoot, r.location));

  if (!fs.existsSync(resolvedLocation)) {
    return emptyScanResult(knowledgeDir, summaries, summaries.subKnowledge.filter(isFollowable), config.warnings);
  }

  const detectedSubKnowledge = mergeBoundaryRefs(summaries.subKnowledge, resolvedLocation, projectRoot, configRules);
  const subProjectPaths = ownedSubProjectPaths(detectedSubKnowledge, projectRoot);
  const rules = configRules.withHardExcludes(subProjectPaths);

  // A location inside a sub-project belongs to that sub base; the excludes only apply below the start folder
  const files: Files = isPathExcluded(resolvedLocation, subProjectPaths)
    ? { new: [], modified: [], deleted: [] }
    : collectFiles(resolvedLocation, summaries, projectRoot, rules, config.include);

  // Entries that are excluded now (a sub-project took them over, the config changed) are not rediscovered as
  // deleted by git mode, which only lists tracked files
  const strayEntries = [...summaries.files.entries()]
    .filter(([absPath, v]) => !v.deleted && rules.isExcluded(absPath))
    .map(([absPath]) => absPath);
  files.deleted = [...new Set([...files.deleted, ...strayEntries])];

  if (files.deleted.length > 0) {
    markFilesAsDeleted(files.deleted, summaries, knowledgeDir, projectRoot);
  }

  const existingRefKeys = new Set(summaries.subKnowledge.map(r => r.knowledgeDir));
  const newRefs = detectedSubKnowledge.filter(r => !existingRefKeys.has(r.knowledgeDir));
  if (newRefs.length > 0) {
    summaries.subKnowledge.push(...newRefs);
    writeSummaries(knowledgeDir, summaries, projectRoot);
  }

  // Files arrays hold abs paths; convert to relative for buildFileMap and output
  const changedSet = new Set([...files.new, ...files.modified]);
  const unanalyzedAbs = [...summaries.files.entries()]
    .filter(([absPath, v]) => !v.deleted && !v.summary && fs.existsSync(absPath))
    .map(([absPath]) => absPath);
  const unanalyzedFilesCount = unanalyzedAbs.filter(abs => !changedSet.has(abs)).length;
  const uniqueAbs = [...new Set([...files.new, ...files.modified, ...unanalyzedAbs])].filter(f => !isSummariesFile(f));
  const changedFilesCount = uniqueAbs.filter(abs => changedSet.has(abs)).length;
  const uniqueFiles = uniqueAbs.map(absPath => ({ absPath, relPath: toRelative(absPath, projectRoot) }));
  const unique = uniqueFiles.map(f => f.relPath);
  const migratedBinaries = migrateLegacyBinarySizes(summaries, new Set(uniqueAbs), resolvedLocation, projectRoot);

  if (unique.length > 0) {
    const allProjectFiles = [...new Set([
      ...unique,
      ...[...summaries.files.entries()].filter(([, v]) => !v.deleted)
        .map(([abs]) => toRelative(abs, projectRoot)),
    ])];
    const summariesRelPath = toRelative(toAbsReal(knowledgeDir, SUMMARIES_FILE), projectRoot);
    const fileMap = buildFileMap(unique, projectRoot, allProjectFiles);
    for (const { absPath, relPath } of uniqueFiles) {
      const fm: FileRefs = fileMap.get(relPath) ?? { imports: {}, exports: [], refs: [] };
      const existing = summaries.files.get(absPath) ?? {};
      const fileEntry = withCurrentStructure(existing, fm, fm.refs.filter(r => r !== summariesRelPath));
      if (existing.summary && changedSet.has(absPath)) {
        const delta = analysisDeltaOf(fm, existing);
        if (delta) fileEntry.analysisDelta = delta;
        else delete fileEntry.analysisDelta;
      }
      summaries.files.set(absPath, fileEntry);
    }
    writeSummaries(knowledgeDir, summaries, projectRoot);
  } else if (migratedBinaries) {
    writeSummaries(knowledgeDir, summaries, projectRoot);
  }

  const extCounts = unique.reduce<Record<string, number>>((acc, f) => {
    const ext = path.extname(f).toLowerCase() || 'none';
    acc[ext] = (acc[ext] ?? 0) + 1;
    return acc;
  }, {});

  return {
    filesToScan: unique,
    subKnowledge: summaries.subKnowledge,
    activeSubKnowledge: summaries.subKnowledge.filter(isFollowable),
    warnings: config.warnings,
    projectStats: {
      knowledgeDir,
      totalFilesInKnowledge: [...summaries.files.values()].filter(f => !f.deleted).length,
      numberOfFilesToScan: unique.length,
      changedFilesCount,
      unanalyzedFilesCount,
      extensionCountsOfFilesToScan: extCounts,
    },
  };
}
