import { extname } from "node:path";

/** MIME types of the image formats the Claude API accepts as image input. */
export type ImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

export type FileType =
  | { readonly kind: "text" }
  | { readonly kind: "image"; readonly mime: ImageMime }
  | { readonly kind: "pdf" }
  | { readonly kind: "office"; readonly ext: string }
  | { readonly kind: "binary" };

export type NonTextFileType = Exclude<FileType, { kind: "text" }>;

/** Same window git and ripgrep use to decide a file is binary. */
export const SNIFF_BYTES = 8000;

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];
const GIF = [0x47, 0x49, 0x46, 0x38]; // "GIF8"
const RIFF = [0x52, 0x49, 0x46, 0x46];
const WEBP = [0x57, 0x45, 0x42, 0x50];
const PDF = [0x25, 0x50, 0x44, 0x46, 0x2d]; // "%PDF-"
const ZIP = [0x50, 0x4b, 0x03, 0x04];
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]; // legacy .doc/.xls/.ppt container

const ZIP_OFFICE_EXTS = new Set([
  ".docx", ".docm", ".dotx", ".xlsx", ".xlsm", ".xltx", ".pptx", ".pptm", ".potx", ".odt", ".ods", ".odp",
]);
const OLE_OFFICE_EXTS = new Set([".doc", ".xls", ".ppt"]);

function hasBytes(buf: Uint8Array, bytes: readonly number[], offset = 0): boolean {
  if (buf.length < offset + bytes.length) return false;
  return bytes.every((b, i) => buf[offset + i] === b);
}

const IMAGE_SIGNATURES: Record<ImageMime, (buf: Uint8Array) => boolean> = {
  "image/png": buf => hasBytes(buf, PNG),
  "image/jpeg": buf => hasBytes(buf, JPEG),
  "image/gif": buf => hasBytes(buf, GIF),
  "image/webp": buf => hasBytes(buf, RIFF) && hasBytes(buf, WEBP, 8),
};

const IMAGE_EXTS: Record<string, ImageMime> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".jpe": "image/jpeg",
  ".jfif": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

function imageMime(buf: Uint8Array, ext: string): ImageMime | undefined {
  const mime = IMAGE_EXTS[ext];
  return mime && IMAGE_SIGNATURES[mime](buf) ? mime : undefined;
}

/**
 * Classifies a file by extension and magic bytes; both must agree, so a text file that happens to
 * start with a signature stays text. Anything else with a NUL byte in the first 8000 bytes (including
 * UTF-16 text and misnamed images) counts as binary. `buf` may be just the leading bytes of the file.
 */
export function classifyFile(buf: Uint8Array, path: string): FileType {
  const ext = extname(path).toLowerCase();
  const mime = imageMime(buf, ext);
  if (mime) return { kind: "image", mime };
  if (ext === ".pdf" && hasBytes(buf, PDF)) return { kind: "pdf" };
  if ((hasBytes(buf, ZIP) && ZIP_OFFICE_EXTS.has(ext)) || (hasBytes(buf, OLE) && OLE_OFFICE_EXTS.has(ext))) {
    return { kind: "office", ext };
  }
  if (buf.subarray(0, SNIFF_BYTES).includes(0)) return { kind: "binary" };
  return { kind: "text" };
}

/** Error message for a file that has no text content, naming a way to read it instead. */
export function nonTextFileMessage(type: NonTextFileType): string {
  switch (type.kind) {
    case "image":
      return `image (${type.mime}) — no text content; batch_read returns it as an image block`;
    case "pdf":
      return "PDF — not readable as text; use the native Read tool (pages parameter) or a PDF text extractor";
    case "office":
      return `Office document (${type.ext}) — not readable as text; convert it first, e.g. pandoc -t markdown for .docx/.odt or a slide/sheet text extractor`;
    case "binary":
      return "binary file — not readable as text";
  }
}
