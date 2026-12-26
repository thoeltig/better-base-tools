import * as fs from 'fs';
import * as path from 'path';
import { readFileClassified } from './file-map.js';
import type { FileRefs } from './file-map.js';
import { fileTypeLabel } from './filetype.js';
import { toAbsReal } from './summary-merger.js';
import type {
  SamplingBatch,
  SamplingFileSummary,
  SummariesData,
  ScanConfig} from '../types.js';
import {
  SAMPLING_DELAY_MS,
  DEFAULT_SCAN_CONFIG,
  BATCHES_DIRECTORY,
  ROLE_VALUES,
  AnalysisSubmission,
} from '../types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp';

// Build intra-scan-set dependency graph (excludes already-summarized files)
function buildDepGraph(files: string[], fileMap: Map<string, FileRefs>): Map<string, Set<string>> {
  const fileSet = new Set(files);
  const graph = new Map<string, Set<string>>();
  for (const file of files) {
    const fr = fileMap.get(file);
    const deps = new Set<string>();
    if (fr) {
      // Local import deps (imports keys that are in the scan set)
      Object.keys(fr.imports).filter(k => fileSet.has(k)).forEach(k => deps.add(k));
      // Text-mention deps
      fr.refs.filter(r => fileSet.has(r)).forEach(r => deps.add(r));
    }
    graph.set(file, deps);
  }
  return graph;
}

// Topological layers: layer 0 = no intra-set deps, layer N+1 = all deps in previous layers
function topoLayers(graph: Map<string, Set<string>>): string[][] {
  const layers: string[][] = [];
  const placed = new Set<string>();
  const all = [...graph.keys()];

  while (placed.size < all.length) {
    const layer = all.filter(f => {
      if (placed.has(f)) return false;
      return [...(graph.get(f) ?? [])].every(d => placed.has(d));
    });
    // Guard against circular deps: force remaining files into final layer
    const toAdd = layer.length > 0 ? layer : all.filter(f => !placed.has(f));
    toAdd.forEach(f => placed.add(f));
    layers.push(toAdd);
  }
  return layers;
}

function estimateTokens(filePath: string, fileMap: Map<string, FileRefs>, numContextFiles: number, charsPerToken: number): number {
  const refs = fileMap.get(filePath);
  const contentTokens = refs ? Math.ceil((refs.sizeChars ?? 0) / charsPerToken) : 500;
  return contentTokens + numContextFiles * 50 + 300; // 300 = response estimate per file
}

function buildBatch(
  files: string[],
  fileMap: Map<string, FileRefs>,
  summaries: SummariesData,
  summarized: Set<string>,
  charsPerToken: number,
  toAbs: (p: string) => string
): SamplingBatch {
  const fileSet = new Set(files);
  const contextReferencedBy = new Map<string, Set<string>>();

  for (const file of files) {
    const fr = fileMap.get(file);
    const allDeps = [...Object.keys(fr?.imports ?? {}), ...(fr?.refs ?? [])];
    for (const dep of allDeps) {
      if (summarized.has(toAbs(dep)) && summaries.files.get(toAbs(dep))?.summary) {
        const refs = contextReferencedBy.get(dep) ?? new Set<string>();
        refs.add(file);
        contextReferencedBy.set(dep, refs);
      }
    }
  }

  const contextFiles = [...contextReferencedBy.entries()].map(([p, refBy]) => ({
    path: p,
    summary: summaries.files.get(toAbs(p))?.summary ?? '',
    referencedBy: [...refBy],
  }));

  const contextPathSet = new Set(contextReferencedBy.keys());
  const fileRefs: Record<string, string[]> = {};
  for (const file of files) {
    const fr = fileMap.get(file);
    if (!fr) continue;
    const entries: string[] = [];
    for (const [k, names] of Object.entries(fr.imports)) {
      if (fileSet.has(k) || contextPathSet.has(k)) {
        entries.push(names.length ? `${k}: ${names.join(', ')}` : k);
      }
    }
    if (entries.length > 0) fileRefs[file] = entries;
  }

  const estimatedTokens = 200 + files.reduce(
    (sum, f) => sum + estimateTokens(f, fileMap, contextFiles.length, charsPerToken),
    0
  );
  return { files, fileRefs, contextFiles, estimatedTokens };
}

export function buildSamplingBatches(
  filesToScan: string[],
  fileMap: Map<string, FileRefs>,
  summaries: SummariesData,
  config: ScanConfig = DEFAULT_SCAN_CONFIG,
  projectRoot = '.'
): SamplingBatch[] {
  const fileSet = new Set(filesToScan);
  const toAbs = (p: string) => toAbsReal(projectRoot, p);
  const summarized = new Set<string>(
    [...summaries.files.entries()].filter(([, v]) => !v.deleted && v.summary).map(([k]) => k)
  );

  // Union-Find
  const parent = new Map<string, string>();
  for (const f of filesToScan) parent.set(f, f);
  const find = (x: string): string => {
    const next = parent.get(x) ?? x;
    if (next === x) return x;
    const root = find(next);
    parent.set(x, root);
    return root;
  };
  const union = (x: string, y: string): void => {
    const rx = find(x), ry = find(y);
    if (rx !== ry) parent.set(rx, ry);
  };

  // Cohesion edge: A imports B or A refs B (both in scan set)
  for (const file of filesToScan) {
    const fr = fileMap.get(file);
    for (const k of Object.keys(fr?.imports ?? {})) {
      if (fileSet.has(k)) union(file, k);
    }
    for (const r of (fr?.refs ?? [])) {
      if (fileSet.has(r)) union(file, r);
    }
  }

  // Cohesion edge: A and B share a summarized intra-project dep
  const summarizedDepToFiles = new Map<string, string[]>();
  for (const file of filesToScan) {
    for (const k of Object.keys(fileMap.get(file)?.imports ?? {})) {
      const absK = toAbs(k);
      if (summarized.has(absK)) {
        const list = summarizedDepToFiles.get(absK) ?? [];
        list.push(file);
        summarizedDepToFiles.set(absK, list);
      }
    }
  }
  for (const [first, ...others] of summarizedDepToFiles.values()) {
    if (first === undefined) continue;
    for (const other of others) union(first, other);
  }

  // Group into components
  const componentMap = new Map<string, string[]>();
  for (const file of filesToScan) {
    const root = find(file);
    const list = componentMap.get(root) ?? [];
    list.push(file);
    componentMap.set(root, list);
  }

  // Topo-sort within each component (deps first), then sort components by first file
  const sortedComponents = [...componentMap.values()].map(files => {
    const subGraph = buildDepGraph(files, fileMap);
    return topoLayers(subGraph).flatMap(l => [...l].sort((a, b) => a.localeCompare(b)));
  }).sort((a, b) => (a[0] ?? '').localeCompare(b[0] ?? ''));

  // Pack components into batches by token budget
  const batches: SamplingBatch[] = [];
  const summarizedNow = new Set(summarized);
  let carryFiles: string[] = [];
  let carryTokens = 200;

  const flush = () => {
    if (carryFiles.length === 0) return;
    batches.push(buildBatch(carryFiles, fileMap, summaries, summarizedNow, config.charsPerToken, toAbs));
    carryFiles.forEach(f => summarizedNow.add(toAbs(f)));
    carryFiles = [];
    carryTokens = 200;
  };

  const addFile = (file: string) => {
    const ft = estimateTokens(file, fileMap, 0, config.charsPerToken);
    if (carryTokens + ft > config.maxTokensPerBatch && carryFiles.length > 0) flush();
    carryFiles.push(file);
    carryTokens += ft;
  };

  for (const component of sortedComponents) {
    const componentTokens = component.reduce(
      (sum, f) => sum + estimateTokens(f, fileMap, 0, config.charsPerToken), 0
    );
    if (componentTokens > config.maxTokensPerBatch) {
      // Oversized component: flush current, split file-by-file in topo order
      flush();
      for (const file of component) addFile(file);
      flush();
    } else if (carryTokens + componentTokens > config.maxTokensPerBatch) {
      flush();
      carryFiles.push(...component);
      carryTokens += componentTokens;
    } else {
      carryFiles.push(...component);
      carryTokens += componentTokens;
    }
  }
  flush();

  return batches;
}

const INDENT_SENSITIVE_EXTS = new Set(['.py', '.yaml', '.yml', '.pug', '.haml', '.coffee']);

function compactContent(content: string, ext: string): string {
  if (INDENT_SENSITIVE_EXTS.has(ext)) {
    return content
      .split('\n')
      .map(line => {
        const trimmed = line.trimEnd();
        if (!trimmed) return null;
        const indent = ((/^(\s*)/.exec(line))?.[1] ?? '').replace(/\t/g, '  ');
        return indent + trimmed.trimStart();
      })
      .filter((l): l is string => l !== null)
      .join('\n');
  }
  return content.replace(/\s+/g, ' ').trim();
}

const NON_TEXT_NOTE_READABLE = 'Content not included. Read each file with a tool that supports its type if one is available (images: batch_read or Read; PDF: Read); otherwise summarise it from its path and type only.';
const NON_TEXT_NOTE_UNREADABLE = 'Content not included. Summarise each file from its path and type only.';

/** Text files as `<file>` blocks with compact content; files without text as content-free `<file/>` entries. */
function buildFileSections(batch: SamplingBatch, projectRoot: string, log: SamplerLog): { text: string[]; nonText: string[] } {
  const text: string[] = [];
  const nonText: string[] = [];
  for (const filePath of batch.files) {
    const absPath = path.resolve(projectRoot, filePath);
    try {
      const file = readFileClassified(absPath, filePath);
      if (!file.isText) {
        nonText.push(`<file path="${filePath}" type="${fileTypeLabel(file.fileType)}" bytes="${file.sizeBytes}"/>`);
        continue;
      }
      const content = compactContent(file.content, path.extname(filePath).toLowerCase());
      const refs = batch.fileRefs[filePath];
      const importsAttr = refs?.length ? ` imports="${refs.join(' | ')}"` : '';
      text.push(`<file path="${filePath}"${importsAttr}>\n${content}\n</file>`);
    } catch {
      log('warning', `Cannot read ${filePath}, skipping`);
    }
  }
  return { text, nonText };
}

function nonTextSection(entries: string[], canReadFiles: boolean): string {
  if (entries.length === 0) return '';
  const note = canReadFiles ? NON_TEXT_NOTE_READABLE : NON_TEXT_NOTE_UNREADABLE;
  return `\n\n--- Files without text content ---\n${note}\n${entries.join('\n')}`;
}

/** canReadFiles: the analysing model has file tools (subagent mode), unlike a sampling request. */
function buildPrompt(batch: SamplingBatch, projectRoot: string, action: string, log: SamplerLog, canReadFiles: boolean): string | null {
  const sections = buildFileSections(batch, projectRoot, log);
  if (sections.text.length === 0 && sections.nonText.length === 0) return null;

  const contextSection = batch.contextFiles.length > 0
    ? `\n--- Additional Context ---\n${batch.contextFiles.map(c =>
        `<context path="${c.path}" referenced_by="${c.referencedBy.join(',')}">
${c.summary}
</context>`
      ).join('\n')}\n`
    : '';

  const actionSection = action ? `\n${action}\n` : '';

  return `Analyze the following ${batch.files.length} file(s). Return a JSON array with one object per file:
[{
  "path": "<exact file path from input>",
  "summary": "<explain content, purpose and key information for understanding this file's role in the codebase — max 450 chars>",
  "role": "<${ROLE_VALUES.join('|')}>",
  "technologies": ["<2-5 key techs>"],
  "searchTags": ["<additional search words not in summary, role, or technologies that help locate this file>"]
}]
${actionSection}${contextSection}
--- Files to Analyze ---
${sections.text.join('\n\n')}${nonTextSection(sections.nonText, canReadFiles)}`;
}

export type SamplerLog = (level: 'info' | 'warning' | 'error', msg: string) => void;
const noopLog: SamplerLog = () => undefined;
export type SamplerProgress = (done: number, total: number, message: string) => Promise<void> | void;

/** Receives the results of one batch; paths are relative to the project root. */
export type SamplingSubmit = (results: SamplingFileSummary[]) => void | Promise<void>;

export async function runSampling(
  batches: SamplingBatch[],
  server: McpServer,
  submit: SamplingSubmit,
  projectRoot: string,
  signal: AbortSignal,
  log: SamplerLog = noopLog,
  onProgress?: SamplerProgress,
  delayMs: number = SAMPLING_DELAY_MS
): Promise<void> {
  // Read through a function: the flag changes during the awaits, but TypeScript keeps the first check's result
  const isAborted = (): boolean => signal.aborted;
  log('info', `Starting: ${batches.length} batch(es)`);

  for (const [i, batch] of batches.entries()) {
    if (isAborted()) { log('info', 'Aborted'); return; }

    try {
      const prompt = buildPrompt(batch, projectRoot, 'Return only the JSON array. No markdown, no explanation.', log, false);
      if (!prompt) { log('warning', `Batch ${i + 1} has no readable files, skipping`); continue; }
      log('info', `Batch ${i + 1}/${batches.length}: ${batch.files.length} file(s) (~${batch.estimatedTokens} tokens)`);

      const response = await server.server.request(
        {
          method: 'sampling/createMessage',
          params: {
            messages: [{ role: 'user', content: { type: 'text', text: prompt } }],
            systemPrompt: 'You analyze source code files and return structured JSON summaries. Return only a valid JSON array, no markdown, no explanation.',
            maxTokens: batch.files.length * 300,
            modelPreferences: {
              hints: [{ name: 'haiku' }, { name: 'claude-3-5-haiku' }],
              speedPriority: 0.8,
              costPriority: 1.0,
              intelligencePriority: 0.2,
            },
          },
        },
        AnalysisSubmission
      );

      if (isAborted()) { log('info', 'Aborted after response, discarding'); return; }

      await submit(response.results as SamplingFileSummary[]);
      log('info', `Batch ${i + 1} saved: ${response.results.length} file(s)`);
    } catch (err) {
      log('error', `Batch ${i + 1} failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    await onProgress?.(i + 1, batches.length, `Batch ${i + 1}/${batches.length}: ${batch.files.length} file(s)`);

    if (i < batches.length - 1) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, delayMs);
        signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
    }
  }
  log('info', 'Complete');
}

export function writeBatchFiles(batches: SamplingBatch[], knowledgeDir: string, projectRoot: string): string[] {
  const batchDir = path.join(knowledgeDir, BATCHES_DIRECTORY);
  fs.mkdirSync(batchDir, { recursive: true });
  // Behaviour instructions live in the project-intel-analyst agent definition, not in the batch file.
  return batches.map((batch, i) => {
    const fp = path.join(batchDir, `batch-${i}.txt`);
    const prompt = buildPrompt(batch, projectRoot, '', noopLog, true) ?? '';
    fs.writeFileSync(fp, prompt);
    return fp;
  });
}
