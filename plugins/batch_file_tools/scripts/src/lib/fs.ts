import { lstat, open, readFile, realpath, stat } from "node:fs/promises";
import { classifyFile, SNIFF_BYTES } from "./filetype.js";
import type { FileType, NonTextFileType } from "./filetype.js";
import { basename, dirname, isAbsolute, relative, resolve, join, sep } from "node:path";
import { homedir } from "node:os";
import type { Reason } from "../types.js";
import { fileURLToPath } from "node:url";
import type { Root, LoggingLevel } from "@modelcontextprotocol/sdk/types.js";
import { looksLikeGlob } from "./glob.js";

const DANGLING_LINK = "EDANGLINGLINK";

/** Display form of a path: forward slashes on Windows, unchanged on POSIX where `\` is a valid filename character. */
export function forwardSlashes(p: string): string {
  return p.split(sep).join("/");
}

/** A text file keeps only its decoded content, any other file only its raw bytes. */
export type ReadFileResult =
  | { readonly ok: true; readonly resolvedPath: string; readonly isText: true; readonly content: string }
  | { readonly ok: true; readonly resolvedPath: string; readonly isText: false; readonly fileType: NonTextFileType; readonly data: Buffer };

export interface ReadFileError {
  readonly ok: false;
  readonly reason: Reason;
  readonly message: string;
}

export async function safeRealpath(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    return p;
  }
}

/**
 * Canonical path for exclude/allow checks, including not-yet-existing files.
 * Glob patterns and unresolvable paths are returned unchanged; guardPath re-resolves the latter and rejects them.
 */
export async function canonicalRequestPath(p: string): Promise<string> {
  if (looksLikeGlob(p)) return safeRealpath(p);
  try {
    return await realpathOfNearestExisting(p);
  } catch {
    return p;
  }
}

export async function readFileClassified(
  inputPath: string,
  allowedDirectories: readonly string[],
): Promise<ReadFileResult | ReadFileError> {
  const guard = await guardPath(inputPath, allowedDirectories, { allowMissing: false });
  if (!guard.ok) return guard;

  try {
    const data = await readFile(guard.resolvedPath);
    const fileType = classifyFile(data, guard.resolvedPath);
    if (fileType.kind === "text") return { ok: true, resolvedPath: guard.resolvedPath, isText: true, content: data.toString("utf8") };
    return { ok: true, resolvedPath: guard.resolvedPath, isText: false, fileType, data };
  } catch (err: unknown) {
    return mapFsError(err);
  }
}

/** File type from the leading bytes only; undefined when the file cannot be read. */
export async function sniffFileType(path: string): Promise<FileType | undefined> {
  let handle;
  try {
    handle = await open(path, "r");
    const buf = Buffer.alloc(SNIFF_BYTES);
    const { bytesRead } = await handle.read(buf, 0, SNIFF_BYTES, 0);
    return classifyFile(buf.subarray(0, bytesRead), path);
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
}

export async function resolveForWrite(
  inputPath: string,
  allowedDirectories: readonly string[],
): Promise<{ ok: true; resolvedPath: string } | ReadFileError> {
  const guard = await guardPath(inputPath, allowedDirectories, { allowMissing: true });
  if (!guard.ok) return guard;
  return { ok: true, resolvedPath: guard.resolvedPath };
}

export async function resolvePaths(
  paths: readonly string[],
): Promise<string[]> {
  const resolved = await Promise.all(
    paths.map(async (p) => {
      if (!p) return null;
      try {
        // Anchor to the nearest existing parent so relative paths, symlinks and
        // not-yet-created files/subfolders resolve to a canonical absolute path.
        return await realpathOfNearestExisting(resolve(expandHome(p)));
      } catch {
        return null;
      }
    }),
  );
  return [...new Set(resolved.filter((p): p is string => p !== null))];
}

export async function resolveExcludePaths(
  specs: readonly string[],
  anchorDirs: readonly string[],
): Promise<string[]> {
  const candidates: string[] = [];
  for (const spec of specs) {
    if (!spec) continue;
    const home = expandHome(spec);
    if (isAbsolute(home)) {
      candidates.push(home);
    } else {
      // Relative excludes anchor to every allowed directory (e.g. project roots),
      // so a repo-shared exclude config applies regardless of where the server
      // was launched.
      for (const dir of anchorDirs) candidates.push(resolve(dir, spec));
    }
  }
  return resolvePaths(candidates);
}

export async function getValidRootDirectories(
  requestedRoots: readonly Root[],
  log: (level: LoggingLevel, data: string, logger?: string) => void,
): Promise<string[]> {
  const validated: string[] = [];
  for (const root of requestedRoots) {
    const resolved = await parseRootUri(root.uri);
    if (!resolved) {
      log("warning", `Skipping invalid root: ${root.uri}`, "roots");
      continue;
    }
    try {
      const stats = await stat(resolved);
      if (stats.isDirectory()) {
        validated.push(resolved);
      } else {
        log("warning", `Skipping non-directory root: ${resolved}`, "roots");
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log("warning", `Skipping unreadable root ${resolved}: ${message}`, "roots");
    }
  }
  return validated;
}

function expandHome(filepath: string): string {
  if (filepath === "~" || filepath.startsWith("~/")) {
    return join(homedir(), filepath.slice(1));
  }
  return filepath;
}

async function parseRootUri(rootUri: string): Promise<string | null> {
  try {
    const raw = rootUri.startsWith("file://") ? fileURLToPath(rootUri) : rootUri;
    return await realpath(resolve(expandHome(raw)));
  } catch {
    return null;
  }
}

interface GuardOptions {
  readonly allowMissing: boolean;
}

type GuardResult =
  | { ok: true; resolvedPath: string }
  | ReadFileError;

async function guardPath(
  inputPath: string,
  allowedDirectories: readonly string[],
  options: GuardOptions,
): Promise<GuardResult> {
  const expanded = resolve(expandHome(inputPath));
  if (allowedDirectories.length === 0) {
    return {
      ok: false,
      reason: "not_authorized",
      message: "no allowed directories configured",
    };
  }

  try {
    const absolute = resolve(expanded);
    const authPath = await realpathOfNearestExisting(absolute);
    if (!isPathAllowed(authPath, allowedDirectories)) {
      return { ok: false, reason: "not_authorized", message: "" };
    }
    const resolvedPath = options.allowMissing ? authPath : await realpath(absolute);
    return { ok: true, resolvedPath };
  } catch (err: unknown) {
    return mapFsError(err);
  }
}

export function isPathAllowed(realPath: string, allowedDirectories: readonly string[]): boolean {
  return allowedDirectories.some((dir) => {
    const rel = relative(dir, realPath);
    return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
  });
}

export function isAccessible(
  realPath: string,
  allowedDirectories: readonly string[],
  excludedPaths: readonly string[] = [],
  approvedPaths: readonly string[] = [],
): boolean {
  // Denied paths are reachable only via an explicit elicitation allow (an exact
  // file or a covering folder); configured allow/include paths never pierce an
  // exclude. Non-denied paths use the standard allow-list check.
  if (excludedPaths.length > 0 && isPathAllowed(realPath, excludedPaths)) {
    return isPathAllowed(realPath, approvedPaths);
  }
  return isPathAllowed(realPath, allowedDirectories);
}

/** Realpath of the nearest existing ancestor with the missing tail re-appended. Throws on a dangling link so it cannot authorize its target. */
export async function realpathOfNearestExisting(absolute: string): Promise<string> {
  let current = absolute;
  const missing: string[] = [];
  while (true) {
    try {
      const real = await realpath(current);
      return missing.length === 0 ? real : resolve(real, ...missing);
    } catch (err: unknown) {
      const e = err as NodeJS.ErrnoException;
      if (e.code !== "ENOENT") throw err;
      if (await lstat(current).then(() => true, () => false)) {
        throw Object.assign(new Error(`dangling link: ${current}`), { code: DANGLING_LINK });
      }
      const parent = dirname(current);
      if (parent === current) throw err;
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

function mapFsError(err: unknown): ReadFileError {
  const e = err as NodeJS.ErrnoException;
  if (e.code === "ENOENT") {
    return { ok: false, reason: "not_found", message: "" };
  }
  if (e.code === "EISDIR") {
    return { ok: false, reason: "is_directory", message: "" };
  }
  if (e.code === "EACCES" || e.code === "EPERM" || e.code === DANGLING_LINK) {
    return { ok: false, reason: "not_authorized", message: "" };
  }
  return { ok: false, reason: "io_error", message: err instanceof Error ? err.message : String(err) };
}
