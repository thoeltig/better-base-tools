import * as path from 'path';
import { KNOWLEDGE_DIRECTORY } from '../types.js';
import { DEFAULT_IGNORED_DIRS } from './knowledge-config.js';

// Windows folder names are case-insensitive, so `Build` must match the ignored dir `build`
const foldCase = (name: string): string => process.platform === 'win32' ? name.toLowerCase() : name;

/** Segments never scanned in any base, whatever the config says. */
const PERMANENT_SEGMENTS: ReadonlySet<string> = new Set(['.git', KNOWLEDGE_DIRECTORY].map(foldCase));

function isWithin(abs: string, dir: string): boolean {
  const rel = path.relative(dir, abs);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

function segmentsBelow(dir: string, abs: string): string[] {
  const rel = path.relative(dir, abs);
  return rel === '' ? [] : rel.split(path.sep);
}

export interface PathRulesInit {
  includes: string[];
  excludes: string[];
  ignoredDirs: ReadonlySet<string>;
}

/**
 * Include/exclude/ignoredDirs rules of one knowledge base. All paths are absolute and inside `root`.
 * The deepest matching include or exclude wins and an include wins a tie; ignored dir names only apply
 * to the segments below the deepest include, so an include pierces everything above it.
 */
export class PathRules {
  private readonly hardExcludes: readonly string[];
  private readonly ignoredDirs: ReadonlySet<string>;

  constructor(readonly root: string, private readonly init: PathRulesInit, hardExcludes: readonly string[] = []) {
    this.hardExcludes = hardExcludes;
    this.ignoredDirs = new Set([...init.ignoredDirs].map(foldCase));
  }

  static defaults(root: string): PathRules {
    return new PathRules(root, { includes: [], excludes: [], ignoredDirs: new Set(DEFAULT_IGNORED_DIRS) });
  }

  /** Same rules plus paths that no include can pierce (own knowledge dir, sub-projects owning their files). */
  withHardExcludes(paths: readonly string[]): PathRules {
    return new PathRules(this.root, this.init, [...this.hardExcludes, ...paths]);
  }

  isExcluded(abs: string): boolean {
    if (!isWithin(abs, this.root)) return false;
    if (this.isHardExcluded(abs)) return true;

    const include = this.deepest(this.init.includes, abs);
    const exclude = this.deepest(this.init.excludes, abs);
    if (exclude !== undefined && (include === undefined || this.depthOf(exclude) > this.depthOf(include))) return true;
    return segmentsBelow(include ?? this.root, abs).some(s => this.ignoredDirs.has(foldCase(s)));
  }

  hasIncludeInside(dir: string): boolean {
    return this.init.includes.some(inc => isWithin(inc, dir));
  }

  /** Walks must enter a folder that is excluded when an include lies inside it. */
  shouldDescend(dir: string): boolean {
    return !this.isExcluded(dir) || (!this.isHardExcluded(dir) && this.hasIncludeInside(dir));
  }

  private isHardExcluded(abs: string): boolean {
    return this.hardExcludes.some(h => isWithin(abs, h)) || segmentsBelow(this.root, abs).some(s => PERMANENT_SEGMENTS.has(foldCase(s)));
  }

  private deepest(rules: readonly string[], abs: string): string | undefined {
    let best: string | undefined;
    for (const rule of rules) {
      if (isWithin(abs, rule) && (best === undefined || this.depthOf(rule) > this.depthOf(best))) best = rule;
    }
    return best;
  }

  private depthOf(rule: string): number {
    return segmentsBelow(this.root, rule).length;
  }
}
