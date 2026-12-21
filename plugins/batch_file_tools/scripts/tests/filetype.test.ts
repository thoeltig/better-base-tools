import { describe, it } from "node:test";
import { expect } from "./helpers/expect.js";
import { classifyFile } from "../src/lib/filetype.js";

const bytes = (...b: number[]) => Uint8Array.from(b);
const ascii = (s: string) => new TextEncoder().encode(s);
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) { out.set(p, offset); offset += p.length; }
  return out;
};

describe("classifyFile", () => {
  it("detects images by magic bytes", () => {
    expect(classifyFile(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0), "a.png")).toEqual({ kind: "image", mime: "image/png" });
    expect(classifyFile(bytes(0xff, 0xd8, 0xff, 0xe0), "a.jpg")).toEqual({ kind: "image", mime: "image/jpeg" });
    expect(classifyFile(ascii("GIF89a"), "a.gif")).toEqual({ kind: "image", mime: "image/gif" });
    expect(classifyFile(concat(ascii("RIFF"), bytes(1, 2, 3, 4), ascii("WEBPVP8 ")), "a.webp")).toEqual({ kind: "image", mime: "image/webp" });
  });

  it("requires extension and magic bytes to agree", () => {
    const png = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00);
    expect(classifyFile(png, "logo.txt")).toEqual({ kind: "binary" });
    expect(classifyFile(png, "logo.jpg")).toEqual({ kind: "binary" });
    expect(classifyFile(ascii("just text"), "fake.png")).toEqual({ kind: "text" });
    expect(classifyFile(ascii("GIF89a is a format"), "notes.txt")).toEqual({ kind: "text" });
    expect(classifyFile(ascii("%PDF-1.7 header explained"), "notes.md")).toEqual({ kind: "text" });
  });

  it("accepts JPEG extension variants case-insensitively", () => {
    for (const name of ["a.jpeg", "a.JPG", "a.jfif", "a.jpe"]) {
      expect(classifyFile(bytes(0xff, 0xd8, 0xff, 0xe0), name)).toEqual({ kind: "image", mime: "image/jpeg" });
    }
  });

  it("keeps SVG as text", () => {
    expect(classifyFile(ascii('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), "icon.svg")).toEqual({ kind: "text" });
  });

  it("does not treat a RIFF file without WEBP tag as image", () => {
    expect(classifyFile(concat(ascii("RIFF"), bytes(0, 0, 0, 0), ascii("WAVE")), "a.wav")).toEqual({ kind: "binary" });
  });

  it("detects PDF", () => {
    expect(classifyFile(ascii("%PDF-1.7\n"), "doc.pdf")).toEqual({ kind: "pdf" });
  });

  it("detects Office documents by container plus extension", () => {
    const zip = bytes(0x50, 0x4b, 0x03, 0x04, 0x14, 0);
    const ole = bytes(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0);
    expect(classifyFile(zip, "Report.DOCX")).toEqual({ kind: "office", ext: ".docx" });
    expect(classifyFile(zip, "deck.pptx")).toEqual({ kind: "office", ext: ".pptx" });
    expect(classifyFile(ole, "old.doc")).toEqual({ kind: "office", ext: ".doc" });
    expect(classifyFile(zip, "archive.zip")).toEqual({ kind: "binary" });
    expect(classifyFile(ole, "thumbs.db")).toEqual({ kind: "binary" });
  });

  it("treats a NUL byte within the sniff window as binary, beyond it as text", () => {
    const early = new Uint8Array(100).fill(0x61);
    early[50] = 0;
    expect(classifyFile(early, "a.bin")).toEqual({ kind: "binary" });
    const late = new Uint8Array(9000).fill(0x61);
    late[8500] = 0;
    expect(classifyFile(late, "a.log")).toEqual({ kind: "text" });
  });

  it("treats UTF-16 as binary and empty or UTF-8 content as text", () => {
    expect(classifyFile(bytes(0xff, 0xfe, 0x61, 0x00), "a.txt")).toEqual({ kind: "binary" });
    expect(classifyFile(new Uint8Array(0), "empty.txt")).toEqual({ kind: "text" });
    expect(classifyFile(new TextEncoder().encode("Grüße ✓"), "u.md")).toEqual({ kind: "text" });
  });
});
