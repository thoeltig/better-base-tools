import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { resolveForWrite } from "./fs.js";
import { classifyFile, nonTextFileMessage } from "./filetype.js";
import type { LineEnding} from "./lines.js";
import { joinLines, splitLines } from "./lines.js";
import type { Reason } from "../types.js";

export interface EditBuffer {
  existed: boolean;
  exists: boolean;
  lines: string[];
  endings: string[];
  defaultEnding: LineEnding;
  resolvedPath: string;
}

export async function loadBuffer(
  path: string,
  allowedDirectories: readonly string[],
): Promise<EditBuffer> {
  const guard = await resolveForWrite(path, allowedDirectories);
  if (!guard.ok) {
    throw new BufferLoadError(guard.reason, guard.message);
  }

  try {
    const data = await readFile(guard.resolvedPath);
    const fileType = classifyFile(data, guard.resolvedPath);
    if (fileType.kind !== "text") {
      throw new BufferLoadError("not_supported", `${nonTextFileMessage(fileType)}; batch_edit only edits text files`);
    }
    const split = splitLines(data.toString("utf8"));
    return {
      existed: true,
      exists: true,
      lines: [...split.lines],
      endings: [...split.endings],
      defaultEnding: split.dominantEnding,
      resolvedPath: guard.resolvedPath,
    };
  } catch (err: unknown) {
    if (err instanceof BufferLoadError) throw err;
    const e = err as NodeJS.ErrnoException;
    if (e.code === "ENOENT") {
      return {
        existed: false,
        exists: false,
        lines: [],
        endings: [],
        defaultEnding: "\n",
        resolvedPath: guard.resolvedPath,
      };
    }
    if (e.code === "EISDIR") {
      throw new BufferLoadError("is_directory", "");
    }
    throw new BufferLoadError("io_error", err instanceof Error ? err.message : String(err));
  }
}

export async function writeBuffer(buf: EditBuffer): Promise<void> {
  await mkdir(dirname(buf.resolvedPath), { recursive: true });
  await writeFile(buf.resolvedPath, joinLines(buf.lines, buf.endings), { encoding: "utf8" });
}

export class BufferLoadError extends Error {
  constructor(
    public readonly reason: Reason,
    message: string,
  ) {
    super(message);
    this.name = "BufferLoadError";
  }
}
