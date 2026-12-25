import * as fs from 'fs';
import * as path from 'path';
import { scanProject, isWithinDir } from './project-scanner.js';
import type { ScanResult } from './project-scanner.js';
import { acquireLockWithWait, releaseLock } from './lock.js';
import { getOrCreateSummaries, mergeSamplingResults, toAbsReal } from './summary-merger.js';
import { SUMMARIES_FILE } from '../types.js';
import type { SamplingFileSummary, ScanConfig, SubKnowledgeRef } from '../types.js';
import type { SamplerLog } from './sampler.js';

const MERGE_LOCK_TIMEOUT_MS = 10_000;

/** A knowledge base with the folder its file keys are relative to; both absolute and resolved by `toAbsReal`. */
export interface KnowledgeBase {
  knowledgeDir: string;
  projectRoot: string;
}

export interface ScannedBase {
  base: KnowledgeBase;
  result: ScanResult;
}

function baseOfKnowledgeDir(knowledgeDir: string): KnowledgeBase {
  const dir = toAbsReal(knowledgeDir, '.');
  return { knowledgeDir: dir, projectRoot: path.dirname(dir) };
}

/** Child base of a stored ref; undefined when its summaries file is gone. */
function childBaseOf(parent: KnowledgeBase, ref: SubKnowledgeRef): KnowledgeBase | undefined {
  const child = baseOfKnowledgeDir(path.resolve(parent.projectRoot, ref.knowledgeDir));
  return fs.existsSync(path.join(child.knowledgeDir, SUMMARIES_FILE)) ? child : undefined;
}

/** Folder a child base is scanned in for this scope; undefined when scope and child do not overlap. */
function childLocationFor(scope: string, child: KnowledgeBase): string | undefined {
  if (isWithinDir(child.projectRoot, scope)) return child.projectRoot;
  if (isWithinDir(scope, child.projectRoot)) return scope;
  return undefined;
}

/**
 * Scans the root base and every nested base reachable through stored refs, root first. A nested base that
 * fails (e.g. its lock is held by another session) is skipped with its subtree and reported via onSkip.
 */
export async function scanKnowledgeTree(
  scope: string,
  knowledgeDir: string,
  config: ScanConfig,
  onSkip: (knowledgeDir: string, err: unknown) => void = () => {}
): Promise<ScannedBase[]> {
  const resolvedScope = toAbsReal(scope, '.');
  const scanned: ScannedBase[] = [];
  const visited = new Set<string>();
  const queue: { base: KnowledgeBase; location: string; knowledgeDirArg: string }[] = [
    { base: baseOfKnowledgeDir(knowledgeDir), location: scope, knowledgeDirArg: knowledgeDir },
  ];

  for (let next = queue.shift(); next; next = queue.shift()) {
    const { base, location, knowledgeDirArg } = next;
    if (visited.has(base.knowledgeDir)) continue;
    visited.add(base.knowledgeDir);

    let result: ScanResult;
    try {
      result = await scanProject(location, knowledgeDirArg, config);
    } catch (err: unknown) {
      if (scanned.length === 0) throw err;
      onSkip(base.knowledgeDir, err);
      continue;
    }
    scanned.push({ base, result });

    for (const ref of result.subKnowledge) {
      const child = childBaseOf(base, ref);
      if (!child || visited.has(child.knowledgeDir)) continue;
      const childLocation = childLocationFor(resolvedScope, child);
      if (childLocation) queue.push({ base: child, location: childLocation, knowledgeDirArg: child.knowledgeDir });
    }
  }
  return scanned;
}

/** Read-only walk of stored refs, root first; mirrors the aggregation in query-engine. */
export function collectKnowledgeBases(knowledgeDir: string): KnowledgeBase[] {
  const root = baseOfKnowledgeDir(knowledgeDir);
  const bases: KnowledgeBase[] = [];
  const visited = new Set<string>();
  const queue: KnowledgeBase[] = [root];

  for (let base = queue.shift(); base; base = queue.shift()) {
    if (visited.has(base.knowledgeDir)) continue;
    visited.add(base.knowledgeDir);
    bases.push(base);
    for (const ref of getOrCreateSummaries(base.knowledgeDir, base.projectRoot).subKnowledge) {
      const child = childBaseOf(base, ref);
      if (child) queue.push(child);
    }
  }
  return bases;
}

/** Deepest base whose project root contains the path. */
export function ownerOf(absPath: string, bases: KnowledgeBase[]): KnowledgeBase | undefined {
  let owner: KnowledgeBase | undefined;
  for (const base of bases) {
    if (!isWithinDir(absPath, base.projectRoot)) continue;
    if (!owner || base.projectRoot.length > owner.projectRoot.length) owner = base;
  }
  return owner;
}

/** Combined files to analyse of all bases, relative to the root base's project root. */
export function combinedFilesToScan(scanned: ScannedBase[]): string[] {
  const rootDir = scanned[0]!.base.projectRoot;
  const combined = new Set<string>();
  for (const { base, result } of scanned) {
    for (const rel of result.filesToScan) {
      combined.add(path.relative(rootDir, path.resolve(base.projectRoot, rel)).replace(/\\/g, '/'));
    }
  }
  return [...combined];
}

function groupByOwner(
  results: SamplingFileSummary[],
  topProjectRoot: string,
  bases: KnowledgeBase[]
): { groups: Map<KnowledgeBase, SamplingFileSummary[]>; dropped: number } {
  const groups = new Map<KnowledgeBase, SamplingFileSummary[]>();
  let dropped = 0;
  for (const result of results) {
    const absPath = toAbsReal(topProjectRoot, result.path);
    const owner = ownerOf(absPath, bases);
    if (!owner) { dropped++; continue; }
    const relPath = path.relative(owner.projectRoot, absPath).replace(/\\/g, '/');
    const group = groups.get(owner) ?? [];
    group.push({ ...result, path: relPath });
    groups.set(owner, group);
  }
  return { groups, dropped };
}

/**
 * Writes results (paths relative to the top project root) to the base owning each file, under that
 * base's lock. Returns the number merged; throws when a lock is not free in time.
 */
export async function mergeRoutedResults(
  results: SamplingFileSummary[],
  topProjectRoot: string,
  bases: KnowledgeBase[],
  log: SamplerLog = () => {}
): Promise<number> {
  const { groups, dropped } = groupByOwner(results, topProjectRoot, bases);
  if (dropped > 0) log('warning', `${dropped} result(s) dropped: file is outside every knowledge base`);

  let merged = 0;
  for (const [owner, group] of groups) {
    if (!await acquireLockWithWait(owner.knowledgeDir, MERGE_LOCK_TIMEOUT_MS)) {
      throw new Error(`Summaries lock in ${owner.knowledgeDir} not released within ${MERGE_LOCK_TIMEOUT_MS}ms`);
    }
    try {
      mergeSamplingResults(owner.knowledgeDir, group, owner.projectRoot);
      merged += group.length;
    } finally {
      releaseLock(owner.knowledgeDir);
    }
  }
  return merged;
}
