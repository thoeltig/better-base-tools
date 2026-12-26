import * as fs from 'fs';
import * as path from 'path';
import { CONFIG_FILE } from '../types.js';
import { toAbsReal } from './summary-merger.js';

/** Directory names skipped at any depth unless a base config replaces the list via `ignoredDirs`. */
export const DEFAULT_IGNORED_DIRS: readonly string[] = [
  'node_modules', 'dist', 'build', '.next', '__pycache__', 'target',
  'bin', 'obj', '.git', '.svn', 'coverage', '.pytest_cache', '.venv',
  'venv', '.env', '.idea', '.meteor', '.angular', '.vscode', '.vs',
  'vendor', 'tmp', '.cache',
];

const KNOWN_KEYS = ['include', 'exclude', 'ignoredDirs'] as const;

/** The config file of a knowledge base exists but cannot be used; the base must not be scanned. */
export class KnowledgeConfigError extends Error {
  constructor(readonly configFile: string, readonly reason: string) {
    super(`Invalid knowledge base config ${configFile}: ${reason}`);
    this.name = 'KnowledgeConfigError';
  }
}

/** Parsed `.knowledge/config.json`; include and exclude are absolute and inside the base root. */
export interface KnowledgeConfig {
  include: string[];
  exclude: string[];
  ignoredDirs: ReadonlySet<string>;
  warnings: string[];
}

function readConfigText(configFile: string): string | undefined {
  try {
    return fs.readFileSync(configFile, 'utf8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new KnowledgeConfigError(configFile, `cannot be read (${err instanceof Error ? err.message : String(err)})`);
  }
}

function parseRoot(configFile: string, text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (err: unknown) {
    throw new KnowledgeConfigError(configFile, `invalid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new KnowledgeConfigError(configFile, 'the root must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function readStringList(configFile: string, root: Record<string, unknown>, key: typeof KNOWN_KEYS[number]): string[] | undefined {
  const value = root[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new KnowledgeConfigError(configFile, `"${key}" must be an array of non-empty strings`);
  value.forEach((entry, i) => {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new KnowledgeConfigError(configFile, `${key}[${i}] must be a non-empty string`);
    }
  });
  return value as string[];
}

function isWithin(abs: string, dir: string): boolean {
  const rel = path.relative(dir, abs);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Resolves entries against the base root; entries outside it are dropped and reported. */
function resolveInsideRoot(key: string, entries: string[], projectRoot: string, warnings: string[]): string[] {
  const resolved: string[] = [];
  for (const entry of entries) {
    const abs = toAbsReal(projectRoot, entry.replace(/\\/g, '/'));
    if (isWithin(abs, projectRoot)) resolved.push(abs);
    else warnings.push(`${key} "${entry}" is outside the knowledge base folder and was ignored`);
  }
  return resolved;
}

/**
 * Reads `<knowledgeDir>/config.json`; a missing file yields the defaults. Throws KnowledgeConfigError for a file
 * that exists but is unusable, because scanning with a guessed config would silently index the wrong files.
 */
export function loadKnowledgeConfig(knowledgeDir: string, projectRoot: string): KnowledgeConfig {
  const configFile = path.join(knowledgeDir, CONFIG_FILE);
  const text = readConfigText(configFile);
  const defaults: KnowledgeConfig = { include: [], exclude: [], ignoredDirs: new Set(DEFAULT_IGNORED_DIRS), warnings: [] };
  if (text === undefined) return defaults;

  const root = parseRoot(configFile, text);
  const warnings: string[] = [];
  for (const key of Object.keys(root)) {
    if (!(KNOWN_KEYS as readonly string[]).includes(key)) warnings.push(`unknown key "${key}" in ${CONFIG_FILE} is ignored`);
  }
  const include = readStringList(configFile, root, 'include') ?? [];
  const exclude = readStringList(configFile, root, 'exclude') ?? [];
  const ignoredDirs = readStringList(configFile, root, 'ignoredDirs');
  ignoredDirs?.filter(d => /[\\/]/.test(d)).forEach(d => warnings.push(`ignoredDirs entry "${d}" contains a path separator and never matches; use a folder name`));

  return {
    include: resolveInsideRoot('include', include, projectRoot, warnings),
    exclude: resolveInsideRoot('exclude', exclude, projectRoot, warnings),
    ignoredDirs: ignoredDirs ? new Set(ignoredDirs) : defaults.ignoredDirs,
    warnings,
  };
}
