
import { existsSync } from 'fs';
import { basename, dirname, extname, relative, resolve } from 'path';
import { getOrCreateSummaries } from './summary-merger.js';
import { inScope, normalizePathTerm } from './query-keywords.js';
import type { 
  FileRole,
  FileSummary,
  FluentFile,
  FluentOutput,
  FormatType,
  GroupedScoredFileSummary,
  HierarchicalGrouping,
  ScoredFileSummary,
  SubKnowledgeRef,
  VerbosityType
} from "../types.js";
import {
  FORMAT_GROUPED
} from "../types.js";

export function query(knowledgeDir: string, keywords: string[], scope: string | undefined, maxResults: number, role: FileRole | undefined, subKnowledgeOverride?: SubKnowledgeRef[]): ScoredFileSummary[] {
  const projectRoot = dirname(resolve(knowledgeDir));
  const pathKeywords = keywords.map(k => normalizePathTerm(k, projectRoot));
  const scopeTerm = scope ? normalizePathTerm(scope, projectRoot) : '';
  const scored: ScoredFileSummary[] = [];
  const visited = new Set<string>();
  
  const scoreFiles = (summaries: ReturnType<typeof getOrCreateSummaries>, pathPrefix: string, summaryProjectRoot: string) => {
    summaries.files.forEach((summary, absPath) => {
      if (summary.deleted) return;
      const relPath = relative(summaryProjectRoot, absPath).replace(/\\/g, '/');
      const prefixedPath = pathPrefix ? `${pathPrefix}/${relPath}`.replace(/\/\//g, '/') : relPath;
      if (!inScope(prefixedPath, scopeTerm)) return;
      if (role && summary.role !== role) return;
      const score = calculateConfidence(keywords, prefixedPath, summary, pathKeywords);
      if (score > 0) {
        const { lastUpdated: _ld, ...summaryRest } = summary;
        scored.push({ fileScore: score, path: prefixedPath, ...summaryRest });
      }
    });
  };

  // Recursively aggregate a knowledge base and every nested sub-knowledge base it references.
  // Refs come from each base's stored `subKnowledge` (collected at scan time), so no filesystem
  // walk happens here; `refsOverride` seeds the first level when no top-level base exists yet.
  const aggregate = (kDir: string, kProjectRoot: string, pathPrefix: string, refsOverride?: SubKnowledgeRef[]): void => {
    const dirKey = resolve(kDir);
    if (visited.has(dirKey)) return;
    visited.add(dirKey);

    const summaries = getOrCreateSummaries(kDir, kProjectRoot);
    scoreFiles(summaries, pathPrefix, kProjectRoot);

    const refs = refsOverride ?? summaries.subKnowledge;
    for (const ref of refs) {
      const childDir = resolve(kProjectRoot, ref.knowledgeDir);
      if (!existsSync(childDir)) continue;
      const childProjectRoot = dirname(childDir);
      const childPrefix = pathPrefix ? `${pathPrefix}/${ref.location}`.replace(/\/\//g, '/') : ref.location;
      aggregate(childDir, childProjectRoot, childPrefix);
    }
  };

  aggregate(knowledgeDir, projectRoot, '', subKnowledgeOverride);

  scored.sort((a, b) => b.fileScore - a.fileScore);
  return scored.slice(0, maxResults);
}

export function generateQueryOutput(queryResult: ScoredFileSummary[], format: FormatType, verbosity: VerbosityType) {
  let output: FluentOutput;
  if (format === FORMAT_GROUPED) {
    const groupValues = groupScoredFiles(queryResult);
    const fallbackToFlat = queryResult.length === 1 || groupValues.every(g => g.files.length === 1);
    if (fallbackToFlat) {
      output = createFlatOutput(queryResult, verbosity);
    } else {
      output = {
        total: queryResult.length,
        grouped: groupValues
          .sort((a, b) => b.folderScore - a.folderScore)
          .map(({ folderScore: _fs, ...rest }) => rest),
      };
    }
  } else {
    output = createFlatOutput(queryResult, verbosity);
  }

  return output;
}

function groupScoredFiles(limited: ScoredFileSummary[]) : HierarchicalGrouping[] {
  const grouped: Record<string, HierarchicalGrouping> = {};
  limited.forEach(item => {
    const folderPath = dirname(item.path).replace(/\\/g, '/') || '.';
    const group = (grouped[folderPath] ??= { folderPath, folderScore: 0, files: [] });
    group.folderScore += item.fileScore;
    if (item.technologies?.length) {
      const set = new Set(group.technologies ?? []);
      item.technologies.forEach(t => set.add(t));
      group.technologies = [...set];
    }
    const fileName = basename(item.path);
    const { path: _p, technologies: _t, lastUpdated: _ld, deleted: _del, sizeCharsWhenAnalysed: _sca, lineCountWhenAnalysed: _lcwa, sizeBytesWhenAnalysed: _sbwa, fileScore: _score, searchTags: _stags, ...restFields } = item;
    const f: GroupedScoredFileSummary = { fileName, ...restFields };
    group.files.push(f);
  });
  return Object.values(grouped);
}

function renderImports(imports: Record<string, string[]> | undefined): string | null {
  if (!imports) return null;
  const entries = Object.entries(imports);
  if (entries.length === 0) return null;
  return entries
    .filter(([, names]) => Array.isArray(names))
    .map(([src, names]) => {
      const label = extname(src) ? basename(src) : src;
      return names.length > 0 ? `${names.join(', ')} from ${label}` : label;
    })
    .join(' | ') || null;
}

function technologiesLabel(technologies: string[] | undefined, verbosity: VerbosityType): string {
  return verbosity !== 'structure' && technologies?.length ? ` | ${technologies.join(', ')}` : '';
}

function fileEntryToFluent(name: string, file: FluentFile, includeTech: boolean, verbosity: VerbosityType = 'full'): string {
  const techStr = includeTech ? technologiesLabel(file.technologies, verbosity) : '';
  const size = file.sizeBytes !== undefined ? ` (Bytes: ${file.sizeBytes})`
    : file.lineCount !== undefined ? ` (Lines: ${file.lineCount}, Chars: ${file.sizeChars})` : '';
  const meta = `<!-- ${name}${size}${file.role ? ` [${file.role}]` : ''}${techStr} -->`;
  const parts: string[] = [meta];
  if (verbosity !== 'structure' && file.summary) parts.push(file.summary);
  if (verbosity !== 'structure' && file.analysisDelta) parts.push(`unanalysed: ${file.analysisDelta}`);
  if (verbosity !== 'semantic') {
    const importsStr = renderImports(file.imports);
    if (importsStr) parts.push(`imports: ${importsStr}`);
  }
  if (verbosity !== 'semantic' && file.exports?.length) parts.push(`exports: ${file.exports.join(', ')}`);
  if (verbosity !== 'semantic' && file.refs?.length) parts.push(`referenced: ${file.refs.join(', ')}`);
  return parts.join('\n');
}

export function outputToFluentText(output: FluentOutput, verbosity: VerbosityType = 'full'): string {
  if (output.grouped) {
    return output.grouped.map(group => {
      const header = `<!-- ${group.folderPath}${technologiesLabel(group.technologies, verbosity)} -->`;
      const files = group.files.map(f => fileEntryToFluent(f.fileName, f, false, verbosity)).join('\n\n');
      return `${header}\n${files}`;
    }).join('\n\n');
  }
  return (output.results ?? []).map(item => fileEntryToFluent(item.path, item, true, verbosity)).join('\n\n');
}

function createFlatOutput(items: ScoredFileSummary[], verbosity: VerbosityType = 'full'): FluentOutput {
  return {
    total: items.length,
    results: items.map(({ deleted: _del, lastUpdated: _ld, sizeCharsWhenAnalysed: _sca, lineCountWhenAnalysed: _lcwa, sizeBytesWhenAnalysed: _sbwa, fileScore: _score, searchTags: _stags, ...rest }) => {
      if (verbosity === 'structure') {
        const { summary: _s, technologies: _t, analysisDelta: _a, ...structRest } = rest;
        return structRest;
      }
      if (verbosity === 'semantic') {
        const { imports: _i, exports: _e, refs: _r, lineCount: _lc, sizeChars: _sc, sizeBytes: _sb, ...semanticRest } = rest;
        return semanticRest;
      }
      return rest;
    }),
  };
}

/** Smaller size divided by larger, 1 when either is unknown; 0 against a non-zero size counts as fully changed. */
function sizeRatio(baseline: number | undefined, current: number | undefined): number {
  if (baseline === undefined || current === undefined) return 1;
  const max = Math.max(baseline, current);
  return max === 0 ? 1 : Math.min(baseline, current) / max;
}

/** A stored role is not validated on load, so any string can occur. */
type ScorableSummary = Omit<FileSummary, 'role'> & { role?: string };

/** pathKeywords holds the normalizePathTerm form of each keyword (same index) and is used for path scoring only. */
export function calculateConfidence(keywords: string[], itemPath: string, summary: ScorableSummary, pathKeywords: string[] = keywords): number {
  let score = 0;
  const pathLower = itemPath.toLowerCase();
  const sumLower = (summary.summary ?? '').toLowerCase();
  const semanticWeight = summary.sizeBytes !== undefined && summary.sizeBytesWhenAnalysed !== undefined
    ? sizeRatio(summary.sizeBytesWhenAnalysed, summary.sizeBytes)
    : sizeRatio(summary.sizeCharsWhenAnalysed, summary.sizeChars);
  keywords.forEach((k, i) => {
    if (sumLower.includes(k)) score += 6 * semanticWeight;
    if (summary.searchTags?.some(t => t.toLowerCase().includes(k))) score += 3 * semanticWeight;
    if (summary.exports?.some(e => e.toLowerCase().includes(k))) score += 4;
    if (summary.imports) {
      if (Object.keys(summary.imports).some(src => src.toLowerCase().includes(k))) score += 4;
      const names = Object.values(summary.imports).flat();
      if (names.some(name => name.toLowerCase().includes(k))) score += 3;
    }
    if (summary.refs?.some(r => r.toLowerCase().includes(k))) score += 3;
    score += pathMatchScore(pathKeywords[i] ?? k, pathLower);
    if (summary.technologies?.some(t => t.toLowerCase().includes(k))) score += 2 * semanticWeight;
    if (summary.role?.toLowerCase().includes(k)) score += 2 * semanticWeight;
  });
  return score;
}
// Highest tier wins, so a keyword naming the file itself outranks files that only reference it
// (content fields sum to at most 27 per keyword, 31 with a substring path hit).
function pathMatchScore(keyword: string, pathLower: string): number {
  if (keyword === '') return 0;
  if (pathLower === keyword) return 50;
  if (pathLower.endsWith(`/${keyword}`)) return 35;
  if (keyword.includes('/') && `/${pathLower}/`.includes(`/${keyword}/`)) return 10;
  return pathLower.includes(keyword) ? 4 : 0;
}
