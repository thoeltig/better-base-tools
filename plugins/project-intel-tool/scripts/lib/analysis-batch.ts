import { buildSamplingBatches } from "./sampler.js";
import type { FileSummary, SamplingBatch, ScanConfig, SummariesData } from "../types.js";
import { buildFileMap } from "./file-map.js";
import { getOrCreateSummaries, toAbsReal } from "./summary-merger.js";
import type { KnowledgeBase } from "./knowledge-tree.js";
import { relative } from "path";

/** Summaries of every base in one map (keys are absolute) so context files of nested bases are available. */
function combinedSummaries(bases: KnowledgeBase[]): SummariesData {
  const [rootBase] = bases;
  if (!rootBase) throw new Error("at least one knowledge base is required");
  const files = new Map<string, FileSummary>();
  for (const base of bases) {
    for (const [abs, summary] of getOrCreateSummaries(base.knowledgeDir, base.projectRoot).files) files.set(abs, summary);
  }
  const root = getOrCreateSummaries(rootBase.knowledgeDir, rootBase.projectRoot);
  return { generated: root.generated, files, subKnowledge: root.subKnowledge };
}

export function prepareAnalysisBatches(
  filesToScan: string[],
  bases: KnowledgeBase[],
  projectRoot: string,
  config: ScanConfig,
): SamplingBatch[] {
  const existingSummaries = combinedSummaries(bases);
  const allProjectFiles = [...new Set([
    ...filesToScan,
    ...[...existingSummaries.files.entries()].filter(([, v]) => !v.deleted)
      .map(([abs]) => relative(toAbsReal(projectRoot, '.'), abs).replace(/\\/g, '/')),
  ])];
  const fileMap = buildFileMap(filesToScan, projectRoot, allProjectFiles);
  return buildSamplingBatches(filesToScan, fileMap, existingSummaries, config, projectRoot);
}
