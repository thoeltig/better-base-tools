import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, before, after } from "node:test";
import { defined, expect } from "./helpers/expect.js";
import { handleBatchRead } from "../src/tools/read.js";
import { handleBatchEdit } from "../src/tools/edit.js";
import { formatReadContent } from "../src/lib/envelope.js";
import type { ReadInput, ReadResult } from "../src/types.js";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// The search term inside the image bytes proves searches skip images instead of scanning them.
const PNG = Buffer.concat([PNG_MAGIC, Buffer.from("\0needle\0")]);

let workDir: string;
let dirCounter = 0;

before(async () => {
  workDir = await realpath(await mkdtemp(join(tmpdir(), "btf-binary-")));
});
after(async () => {
  await rm(workDir, { recursive: true, force: true });
});

/** Fresh subfolder per test so glob patterns only see that test's files. */
async function folder(files: Record<string, string | Buffer>): Promise<string> {
  const dir = join(workDir, `d${++dirCounter}`);
  await mkdir(dir);
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
  return dir;
}

const read = (input: ReadInput) => handleBatchRead(input, [workDir]);

describe("batch_read — images", () => {
  it("returns an image result with media type and size, data only in the images map", async () => {
    const dir = await folder({ "logo.png": PNG });
    const p = join(dir, "logo.png");
    const out = await read({ requests: [{ path: p, mode: "compact" }] });
    const r = defined(out.results[0]);
    expect(r.error).toBeUndefined();
    expect(r.media_type).toBe("image/png");
    expect(r.size_bytes).toBe(PNG.length);
    expect(r.content).toBe("");
    expect(out.images.get(p)).toEqual({ mimeType: "image/png", base64: PNG.toString("base64") });
    expect(out.sources.has(p)).toBe(false);
  });

  it("collapses repeated and sliced requests on one image into a single result", async () => {
    const dir = await folder({ "logo.png": PNG });
    const p = join(dir, "logo.png");
    const out = await read({ requests: [
      { path: p, mode: "compact", offset: 1, count: 2 },
      { path: p, mode: "verbatim", offset: 50, count: 2 },
    ] });
    expect(out.results).toHaveLength(1);
    expect(defined(out.results[0]).media_type).toBe("image/png");
  });
});

describe("batch_read — files without text", () => {
  it("rejects PDF, Office and other binaries with a hint", async () => {
    const dir = await folder({
      "a.pdf": "%PDF-1.4\n",
      "b.docx": Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]),
      "c.bin": Buffer.from([0x01, 0x00, 0x02]),
    });
    const out = await read({ requests: ["a.pdf", "b.docx", "c.bin"].map(n => ({ path: join(dir, n), mode: "compact" as const })) });
    const [pdf, docx, bin] = out.results;
    expect(defined(pdf).error?.reason).toBe("not_supported");
    expect(defined(pdf).error?.message).toContain("native Read");
    expect(defined(docx).error?.message).toContain("(.docx)");
    expect(defined(bin).error?.message).toContain("binary file");
  });

  it("glob search skips binaries without errors", async () => {
    const dir = await folder({ "a.txt": "x\nneedle\n", "logo.png": PNG, "c.bin": Buffer.from("\0needle") });
    const out = await read({ requests: [{ path: join(dir, "*"), mode: "verbatim", searchTerm: "needle" }] });
    expect(out.results.filter(r => r.error)).toHaveLength(0);
    const matched = out.results.filter(r => (r.match_count ?? 0) > 0);
    expect(matched.map(r => r.path)).toEqual([join(dir, "a.txt")]);
    expect(defined(matched[0]).content).toBe("2:needle");
  });

  it("glob search matching only binaries reports no matches", async () => {
    const dir = await folder({ "logo.png": PNG });
    const out = await read({ requests: [{ path: join(dir, "*.png"), mode: "compact", searchTerm: "needle" }] });
    expect(defined(out.results[0]).match_count).toBe(0);
    const text = formatReadContent(out).map(b => (b.type === "text" ? b.text : "")).join("");
    expect(text).toContain("No matches for 'needle'");
  });

  it("search on an explicitly named binary is an error", async () => {
    const dir = await folder({ "logo.png": PNG });
    const out = await read({ requests: [{ path: join(dir, "logo.png"), mode: "compact", searchTerm: "needle" }] });
    expect(defined(out.results[0]).error?.reason).toBe("not_supported");
    expect(defined(out.results[0]).error?.message).toContain("not searched");
  });
});

describe("formatReadContent — images", () => {
  const image = (path: string): ReadResult => ({
    path, mode_applied: "compact", lines: 0, returned_lines: 0, truncated: false, content: "", media_type: "image/png", size_bytes: 2048,
  });

  it("emits a header block followed by an image block", () => {
    const blocks = formatReadContent({ results: [image("/a.png")], images: new Map([["/a.png", { mimeType: "image/png", base64: "AAAA" }]]) });
    expect(blocks).toHaveLength(2);
    const [header] = blocks;
    expect(header?.type === "text" && header.text).toBe("<!-- Image '/a.png' (image/png, 2.0 KB) -->\n");
    expect(blocks[1]).toEqual({ type: "image", data: "AAAA", mimeType: "image/png", annotations: { audience: ["assistant"], priority: 0.8 } });
  });

  it("omits images beyond the output budget but always emits the first", () => {
    const images = new Map([["/a.png", { mimeType: "image/png", base64: "AAAA" }], ["/b.png", { mimeType: "image/png", base64: "BBBB" }]]);
    const blocks = formatReadContent({ results: [image("/a.png"), image("/b.png")], images }, [], false, 100);
    expect(blocks.filter(b => b.type === "image")).toHaveLength(1);
    const last = defined(blocks.at(-1));
    expect(last.type === "text" && last.text).toContain("could not return: /b.png");
  });
});

describe("batch_edit — files without text", () => {
  const edit = (path: string, old: string) => handleBatchEdit({ files: [{ path, ops: [{ type: "replace_all", old, new: "X" }] }] }, [workDir], false);

  it("refuses to edit a binary file and leaves it unchanged", async () => {
    const dir = await folder({ "logo.png": PNG });
    const p = join(dir, "logo.png");
    const out = await edit(p, "needle");
    expect(defined(out.results[0]).status).toBe("error");
    expect(defined(out.results[0]).error?.reason).toBe("not_supported");
    expect(await readFile(p)).toEqual(PNG);
  });

  it("glob edits skip binaries and edit text files", async () => {
    const dir = await folder({ "a.txt": "needle\n", "logo.png": PNG });
    const out = await edit(join(dir, "*"), "needle");
    expect(out.results.map(r => [r.path, r.status])).toEqual([[join(dir, "a.txt"), "ok"]]);
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("X\n");
    expect(await readFile(join(dir, "logo.png"))).toEqual(PNG);
  });

  it("glob edit matching only binaries is an error", async () => {
    const dir = await folder({ "logo.png": PNG });
    const out = await edit(join(dir, "*.png"), "needle");
    expect(defined(out.results[0]).error?.reason).toBe("not_supported");
    expect(defined(out.results[0]).error?.message).toContain("no text files matched");
  });
});
