import { z } from "zod";

export const ReadMode = z.enum([
  "compact",
  "verbatim",
])
  .default("compact");
export type ReadMode = z.infer<typeof ReadMode>;

export const Reason = z.enum([
    "not_absolute",
    "not_found",
    "is_directory",
    "not_authorized",
    "ambiguous",
    "invalid_range",
    "not_supported",
    "io_error",
    "unparseable"
  ]);
export type Reason = z.infer<typeof Reason>;

export const FileError = z.object({
    reason: Reason,
    message: z.string(),
  })
  .strict();
export type FileError = z.infer<typeof FileError>;

export const ReadRequest = z.object({
    path: z.string().min(1).max(260)
      .describe("Absolute or relative file path (relative resolves from the working directory), a directory (expands to its immediate children), or a glob pattern (`*` matches within one path segment, `**` recurses across segments — e.g. `proj/**/*.ts`)"),
    mode: ReadMode
      .describe("'compact' (DEFAULT) — cheapest read; collapses lines and strips indent/whitespace runs, yet still a valid replace/replace_all anchor because batch_edit falls back to whitespace-normalized matching. 'verbatim' — the file's exact bytes, indentation and line endings included."),
    offset: z.number().int().min(1).optional()
      .describe("1-indexed start line (ignored for search)"),
    count: z.number().int().min(0).optional()
      .describe("read: max lines to return; search: context lines around each match (default 0)"),
    searchTerm: z.string().min(1).optional()
      .describe("If set: search file(s) for this literal text (case-sensitive, like batch_edit anchors; use searchRegex to ignore case; text with line breaks matches across lines); count adds that many context lines around each match. verbatim prints ripgrep-style lines, 'N:content' for matched lines and 'N-content' for context; compact collapses each run of consecutive lines into one 'N..M:content' line. All searches on one file are bundled into one result (verbatim if any of them asks for it), each with its own count and match count."),
    searchRegex: z.string().min(1).optional()
      .describe("Like searchTerm, but a JavaScript regular expression and case-insensitive (a pattern containing \\n matches across lines, ^ and $ still mean line start and end); mutually exclusive with searchTerm."),
  })
  .strict()
  .refine(r => r.searchTerm === undefined || r.searchRegex === undefined, {
    message: "searchTerm and searchRegex are mutually exclusive",
  });
export type ReadRequest = z.infer<typeof ReadRequest>;

export const ReadInput = z.object({
    requests: z.array(ReadRequest).min(1),
  })
  .strict();
export type ReadInput = z.infer<typeof ReadInput>;

export const SearchCount = z.object({
    search_term: z.string().optional(),
    search_regex: z.string().optional(),
    match_count: z.number().int().min(0),
  })
  .strict();
export type SearchCount = z.infer<typeof SearchCount>;

export const ReadResult = z.object({
    path: z.string().min(1).max(260)
      .describe("Absolute path"),
    mode_applied: ReadMode,
    lines: z.number().int().min(0)
      .describe("Total line count (0 on error)"),
    returned_lines: z.number().int().min(0)
      .describe("Source lines covered by content; compact output may span fewer physical lines"),
    truncated: z.boolean()
      .describe("True if count limited the output"),
    content: z.string(),
    match_count: z.number().int().min(0).optional()
      .describe("Distinct matched lines or multi-line ranges across all bundled searches (search mode only)"),
    searches: z.array(SearchCount).optional()
      .describe("Searches bundled into this result — all searches on one file with the same count — with their own match counts (search mode only)"),
    start_line: z.number().int().min(1).optional()
      .describe("1-indexed first line of the returned content (regular reads only)"),
    media_type: z.string().optional()
      .describe("MIME type when the file is returned as an image block instead of text content"),
    size_bytes: z.number().int().min(0).optional()
      .describe("File size in bytes (images only)"),
    error: FileError.optional(),
  })
  .strict();
export type ReadResult = z.infer<typeof ReadResult>;

export const ReadOutput = z.object({
    results: z.array(ReadResult).min(1),
  })
  .strict();
export type ReadOutput = z.infer<typeof ReadOutput>;

export interface ImageData {
  readonly mimeType: string;
  readonly base64: string;
}

/**
 * ReadOutput plus raw file text per resolved path, for re-slicing on truncation, and image data per path.
 * Internal; never sent to the client as structured content.
 */
export type ReadOutputWithSources = ReadOutput & {
  readonly sources: ReadonlyMap<string, string>;
  readonly images: ReadonlyMap<string, ImageData>;
};

export const OpType = z.enum([
    "replace",
    "replace_all",
    "insert_at_line",
    "replace_range",
    "write"
  ]);
export type OpType = z.infer<typeof OpType>;

const OpReplace = z.object({
    type: z.literal("replace"),
    old: z.string().min(1)
      .describe("Text to find and replace at ONE site; must match exactly one location, and several matches return an 'ambiguous' error naming their lines. Use for a targeted change at a site you located in a read. The uniqueness rule is a safety net, so answer 'ambiguous' by extending the anchor with neighbouring lines — not by switching to replace_all, which would also rewrite the sites you did not mean. Anchors should begin and end with real characters; leading and trailing whitespace or blank lines are ignored"),
    new: z.string()
      .describe("Replacement text; use empty to delete text"),
    stopOnError: z.boolean().optional(),
  })
  .strict();

const OpReplaceAll = z.object({
    type: z.literal("replace_all"),
    old: z.string().min(1)
      .describe("Text to find and replace at EVERY occurrence, in every file the path matches; no uniqueness requirement and no error if the count is not what you expected. Use for mechanical sweeps where all sites must change identically — renaming an identifier, retargeting an import, updating a repeated literal — typically with a glob or directory path. Confirm the count with a batch_read searchTerm first, since a too-broad anchor silently rewrites sites you never inspected"),
    new: z.string()
      .describe("Replacement text; use empty to delete text"),
    stopOnError: z.boolean().optional(),
  })
  .strict();

const OpInsertAtLine = z
  .object({
    type: z.literal("insert_at_line"),
    line: z.number().int().min(1)
      .describe("1-indexed line where to insert text"),
    content: z.string().min(1)
      .describe("Text to insert"),
    stopOnError: z.boolean().optional(),
  })
  .strict();

const OpReplaceRange = z
  .object({
    type: z.literal("replace_range"),
    start: z.number().int().min(1)
      .describe("1-indexed line where text replace starts"),
    end: z.number().int().min(1)
      .describe("1-indexed line where text replace ends"),
    content: z.string()
      .describe("Replacement text"),
    stopOnError: z.boolean().optional(),
  })
  .strict();

const OpWrite = z.object({
    type: z.literal("write"),
    mode: z.enum(["append", "overwrite"])
      .describe("'append' adds content to EOF; 'overwrite' replaces full file content. Both auto-create the file and any missing parent directories."),
    content: z.string()
      .describe("Text to write; empty allowed only in overwrite mode (truncates to empty file)"),
    stopOnError: z.boolean().optional(),
  })
  .strict();

export const EditOp = z.discriminatedUnion("type", [
    OpReplace,
    OpReplaceAll,
    OpInsertAtLine,
    OpReplaceRange,
    OpWrite,
  ]);
export type EditOp = z.infer<typeof EditOp>;

export const EditFile = z.object({
    path: z.string().min(1).max(260)
      .describe("Absolute or relative path (relative resolves from working directory). For `replace`/`replace_all`/`write(append)` ops: also accepts a glob pattern (`*` matches within one path segment; `**` recurses across segments — e.g. `proj/**/*.ts`) or a directory path (single level — use an explicit `**` glob for recursive walks). Other ops require a concrete file path."),
    stopOnError: z.boolean().optional(),
    ops: z.array(EditOp).min(1)
      .describe("Discriminated by 'type': replace {old,new} | replace_all {old,new} | insert_at_line {line,content} | replace_range {start,end,content} | write {mode,content}. Use replace with new='' to delete matched text. Each op accepts an optional `stopOnError` boolean."),
  })
  .strict();
export type EditFile = z.infer<typeof EditFile>;

export const EditInput = z.object({
    stopOnError: z.boolean().optional()
      .describe("Stop on first error. Default false (continue): a failed op or file does not skip remaining work. Set true to abort: in-file ops after a failure get status:'skipped'; subsequent files get status:'skipped' when set at root. Resolution within a file: op.stopOnError ?? file.stopOnError ?? root.stopOnError ?? false (first defined wins). Across-file abort uses the root flag only; file-level scopes within-file."),
    files: z.array(EditFile).min(1),
  })
  .strict();
export type EditInput = z.infer<typeof EditInput>;

export const NearestAnchor = z.object({
    start_line: z.number().int().min(1)
      .describe("1-indexed line where anchor starts"),
    end_line: z.number().int().min(1)
      .describe("1-indexed line where anchor ends"),
    content: z.string().min(1)
      .describe("Nearest possible anchor"),
  })
  .strict();
export type NearestAnchor = z.infer<typeof NearestAnchor>;

export const ErrorHint = z.object({
    nearest_anchor: NearestAnchor.optional(),
    match_lines: z.array(z.number().int().positive()).optional(),
    next_action: z.string(),
  })
  .strict();
export type ErrorHint = z.infer<typeof ErrorHint>;

export const OpStatus = z.enum([
    "ok",
    "error",
    "skipped"
  ]);
export type OpStatus = z.infer<typeof OpStatus>;

export const OpResult = z.object({
    index: z.number().int().min(0).optional(),
    status: OpStatus,
    type: OpType.optional(),
    target: z.string().optional()
      .describe("Short identifier for what the op addressed (anchor excerpt, line range, or write mode), so a failure names the op without relying on its index"),
    reason: Reason.optional(),
    hint: ErrorHint.optional(),
  })
  .strict();
export type OpResult = z.infer<typeof OpResult>;

export const FileStatus = z.enum([
    "ok",
    "partial",
    "error",
    "skipped"
  ]);
export type FileStatus = z.infer<typeof FileStatus>;

export const FileResult = z.object({
    path: z.string().min(1).max(260)
      .describe("Absolute path"),
    status: FileStatus,
    error: FileError.optional(),
    ops: z.array(OpResult),
    totalOps: z.number().int().min(0),
  })
  .strict();
export type FileResult = z.infer<typeof FileResult>;

export const EditOutput = z.object({
    results: z.array(FileResult).min(1),
  })
  .strict();
export type EditOutput = z.infer<typeof EditOutput>;

export const EditTextInput = z.object({
    content: z.string().min(1)
      .describe("Full text-format edit blob. See tool description for grammar."),
  })
  .strict();
export type EditTextInput = z.infer<typeof EditTextInput>;

export const AudienceType = z.enum([
    'user',
    'assistant'
  ]);
export type AudienceType = z.infer<typeof AudienceType>;

const ContentAnnotations = z.object({
    audience: z.array(AudienceType).optional(),
    priority: z.number().min(0.0).max(1.0).optional(),
    lastModified: z.string().optional()
  }).strip().strict();

export const ToolContentResult = z.object({
    type: z.literal("text"),
    text: z.string(),
    annotations: ContentAnnotations.optional(),
    _meta: z.record(z.string(), z.unknown()).optional()
  }).strip().strict();
  
export type ToolContentResult = z.infer<typeof ToolContentResult>;

export const ImageToolContent = z.object({
    type: z.literal("image"),
    data: z.string().describe("Base64-encoded image bytes"),
    mimeType: z.string(),
    annotations: ContentAnnotations.optional(),
    _meta: z.record(z.string(), z.unknown()).optional()
  }).strip().strict();

export type ImageToolContent = z.infer<typeof ImageToolContent>;

/** Blocks batch_read may return: text for every result, plus one image block per image file. */
export type ReadToolContent = ToolContentResult | ImageToolContent;