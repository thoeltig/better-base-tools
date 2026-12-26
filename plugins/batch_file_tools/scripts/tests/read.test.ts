import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, before, after } from "node:test";
import { defined, expect } from "./helpers/expect.js";
import { handleBatchRead } from "../src/tools/read.js";
import { ReadRequest } from "../src/types.js";
import type { ReadInput } from "../src/types.js";

let workDir: string;

before(async () => {
  workDir = await realpath(await mkdtemp(join(tmpdir(), "btf-read-")));
});

after(async () => {
  await rm(workDir, { recursive: true, force: true });
});

async function fixture(name: string, content: string): Promise<string> {
  const p = join(workDir, name);
  await writeFile(p, content, { encoding: "utf8" });
  return p;
}

async function read(input: ReadInput) {
  return handleBatchRead(input, [workDir]);
}

describe("handleBatchRead", () => {
  it("reads a single file in verbatim mode", async () => {
    const p = await fixture("a.txt", "one\ntwo\nthree\n");
    const out = await read({ requests: [{ path: p, mode: "verbatim" }] });
    expect(out.results).toHaveLength(1);
    const r = defined(out.results[0]);
    expect(r.path).toBe(p);
    expect(r.mode_applied).toBe("verbatim");
    expect(r.lines).toBe(3);
    expect(r.returned_lines).toBe(3);
    expect(r.truncated).toBe(false);
    expect(r.content).toBe("one\ntwo\nthree\n");
    expect(out.sources.get(p)).toBe("one\ntwo\nthree\n");
    expect(r.error).toBeUndefined();
  });

  it("reads multiple files in one call, preserving order", async () => {
    const a = await fixture("multi_a.txt", "A1\nA2\n");
    const b = await fixture("multi_b.txt", "B1\n");
    const out = await read({
      requests: [
        { path: a, mode: "verbatim" },
        { path: b, mode: "verbatim" },
      ],
    });
    expect(out.results.map((r) => r.path)).toEqual([a, b]);
    expect(defined(out.results[0]).content).toBe("A1\nA2\n");
    expect(defined(out.results[1]).content).toBe("B1\n");
  });

  it("results follow request order across searches, slices and files", async () => {
    const a = await fixture("order_a.ts", "a1\na2\na3\na4\na5\na6\n");
    const b = await fixture("order_b.ts", "b1\n");
    const out = await read({
      requests: [
        { path: a, mode: "verbatim", offset: 2, count: 1 },
        { path: a, mode: "verbatim", searchTerm: "a4" },
        { path: join(workDir, "missing-order.ts"), mode: "verbatim" },
        { path: b, mode: "verbatim" },
        { path: a, mode: "verbatim", offset: 6, count: 1 },
      ],
    });
    expect(out.results.map(r => r.content || r.error?.reason)).toEqual(["a2\n", "4:a4", "not_found", "b1\n", "a6\n"]);
  });

  it("merged ranges take the position of their earliest request", async () => {
    const a = await fixture("order_merge_a.ts", "a1\na2\na3\na4\n");
    const b = await fixture("order_merge_b.ts", "b1\n");
    const out = await read({
      requests: [
        { path: b, mode: "verbatim" },
        { path: a, mode: "verbatim", offset: 1, count: 2 },
        { path: b, mode: "verbatim", searchTerm: "b1" },
        { path: a, mode: "verbatim", offset: 2, count: 3 },
      ],
    });
    expect(out.results.map(r => r.content)).toEqual(["b1\n", "a1\na2\na3\na4\n", "1:b1"]);
  });

  it("raw mode preserves CRLF byte-exactly", async () => {
    const p = await fixture("crlf.txt", "x\r\ny\r\n");
    const out = await read({ requests: [{ path: p, mode: "verbatim" }] });
    expect(defined(out.results[0]).content).toBe("x\r\ny\r\n");
  });

  it("offset and count respected; truncated flag set correctly", async () => {
    const p = await fixture("long.txt", "L1\nL2\nL3\nL4\nL5\n");
    const out = await read({
      requests: [{ path: p, mode: "verbatim", offset: 2, count: 2 }],
    });
    const r = defined(out.results[0]);
    expect(r.content).toBe("L2\nL3\n");
    expect(r.start_line).toBe(2);
    expect(r.lines).toBe(5);
    expect(r.returned_lines).toBe(2);
    expect(r.truncated).toBe(true);
  });

  it("offset past EOF: start_line reports the clamped start", async () => {
    const p = await fixture("clamp.txt", "L1\nL2\nL3\nL4\nL5\n");
    const out = await read({ requests: [{ path: p, mode: "verbatim", offset: 300, count: 3 }] });
    const r = defined(out.results[0]);
    expect(r.content).toBe("L3\nL4\nL5\n");
    expect(r.start_line).toBe(3);
    expect(r.returned_lines).toBe(3);
  });

  it("missing file returns an error entry, not a throw", async () => {
    const missing = join(workDir, "does_not_exist.txt");
    const out = await read({
      requests: [{ path: missing, mode: "verbatim" }],
    });
    const r = defined(out.results[0]);
    expect(r.content).toBeDefined();
    expect(r.error?.reason).toBe("not_found");
    expect(r.error?.message).toBe("");
    expect(r.lines).toBe(0);
  });

  it("batch continues through missing files", async () => {
    const ok = await fixture("ok.txt", "hi\n");
    const missing = join(workDir, "nope.txt");
    const out = await read({
      requests: [
        { path: missing, mode: "verbatim" },
        { path: ok, mode: "verbatim" },
      ],
    });
    expect(out.results).toHaveLength(2);
    expect(defined(out.results[0]).error?.reason).toBe("not_found");
    expect(defined(out.results[1]).content).toBe("hi\n");
  });

  it("compact mode on non-indent-sensitive file collapses to single line", async () => {
    const p = await fixture("compact.ts", "const a = 1;\n\n\nconst b = 2;\n");
    const out = await read({
      requests: [{ path: p, mode: "compact" }],
    });
    const r = defined(out.results[0]);
    expect(r.mode_applied).toBe("compact");
    expect(r.content).toBe("const a = 1; const b = 2;");
    expect(r.lines).toBe(4);
    expect(r.returned_lines).toBe(4);
  });

  it("relative paths resolve from cwd, not_authorized when outside allowed dirs", async () => {
    const out = await read({
      requests: [{ path: "relative/path.txt", mode: "verbatim" }],
    });
    expect(defined(out.results[0]).error?.reason).toBe("not_authorized");
  });

  it("search: single match, no context", async () => {
    const p = await fixture("search.ts", "const a = 1;\nconst b = 2;\nconst c = 3;\n");
    const out = await read({ requests: [{ path: p, mode: "verbatim", searchTerm: "const b" }] });
    const r = defined(out.results[0]);
    expect(r.match_count).toBe(1);
    expect(r.content).toContain("2:const b = 2;");
  });

  it("search: multiple matches", async () => {
    const p = await fixture("multi-search.ts", "foo();\nbar();\nfoo();\n");
    const out = await read({ requests: [{ path: p, mode: "verbatim", searchTerm: "foo" }] });
    const r = defined(out.results[0]);
    expect(r.match_count).toBe(2);
    expect(r.content).toContain("1:foo();");
    expect(r.content).toContain("3:foo();");
  });

  it("search: multiple matches on the same line returns that line once", async () => {
    const p = await fixture("same-line.ts", "foo foo foo\nbar\n");
    const out = await read({ requests: [{ path: p, mode: "verbatim", searchTerm: "foo" }] });
    const r = defined(out.results[0]);
    expect(r.match_count).toBe(1);
    expect(r.content).toContain("1:foo foo foo");
  });

  it("search: no match returns match_count=0 and empty content", async () => {
    const p = await fixture("no-match.ts", "const x = 1;\n");
    const out = await read({ requests: [{ path: p, mode: "verbatim", searchTerm: "zzznomatch" }] });
    const r = defined(out.results[0]);
    expect(r.searches).toEqual([{ search_term: "zzznomatch", match_count: 0 }]);
    expect(r.match_count).toBe(0);
    expect(r.content).toBe("");
  });

  it("search: count controls context lines around match", async () => {
    const p = await fixture("ctx.ts", "line1\nline2\ntarget\nline4\nline5\n");
    const out = await read({ requests: [{ path: p, mode: "verbatim", searchTerm: "target", count: 1 }] });
    const r = defined(out.results[0]);
    expect(r.match_count).toBe(1);
    expect(r.content).toContain("line2");
    expect(r.content).toContain("target");
    expect(r.content).toContain("line4");
    expect(r.content).not.toContain("line1");
  });

  it("schema: accepts count=0", () => {
    expect(ReadRequest.safeParse({ path: "x.ts", mode: "compact", searchTerm: "a", count: 0 }).success).toBe(true);
    expect(ReadRequest.safeParse({ path: "x.ts", mode: "compact", count: -1 }).success).toBe(false);
  });

  it("search: count=0 returns inline matches like unset count", async () => {
    const p = await fixture("ctx0.ts", "line1\ntarget\nline3\n");
    const out = await read({ requests: [{ path: p, mode: "verbatim", searchTerm: "target", count: 0 }] });
    const r = defined(out.results[0]);
    expect(r.searches).toEqual([{ search_term: "target", match_count: 1 }]);
    expect(r.match_count).toBe(1);
    expect(r.content).toBe("2:target");
  });

  it("read: count=0 reads to end of file", async () => {
    const p = await fixture("read-count0.ts", "L1\nL2\nL3\n");
    const out = await read({ requests: [{ path: p, mode: "verbatim", offset: 2, count: 0 }] });
    const r = defined(out.results[0]);
    expect(r.returned_lines).toBe(2);
    expect(r.content).toBe("L2\nL3\n");
  });

  it("search: verbatim labels every line, overlapping windows show each line once", async () => {
    const p = await fixture("merge-overlap.ts", "a\nb\nc\nd\ne\nf\n");
    const out = await read({ requests: [{ path: p, mode: "verbatim", searchTerm: "b", count: 2 }] });
    const r = defined(out.results[0]);
    expect(r.match_count).toBe(1);
    expect(r.returned_lines).toBe(4);
    expect(r.content).toBe("1-a\n2:b\n3-c\n4-d");
  });

  it("search: gaps between context windows are not filled", async () => {
    // matches at lines 1 and 8, count=2 → lines 1-3 and 6-10; lines 4-5 stay out
    const lines = Array.from({ length: 20 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
    const p = await fixture("merge-gap.ts", lines.replace("line1\n", "TARGET\n").replace("line8\n", "TARGET\n"));
    const out = await read({
      requests: [
        { path: p, mode: "verbatim", searchTerm: "TARGET", count: 2 },
        { path: p, mode: "compact", searchTerm: "TARGET", count: 2 },
      ],
    });
    const r = defined(out.results[0]);
    expect(r.match_count).toBe(2);
    expect(r.content).toBe("1:TARGET\n2-line2\n3-line3\n6-line6\n7-line7\n8:TARGET\n9-line9\n10-line10");
  });

  it("search: compact prints each run of consecutive lines as one line, adjacent matches included", async () => {
    const p = await fixture("compact-runs.ts", "x = 1;\nhit();\nhit();\ny = 2;\nz = 3;\nhit();\n");
    const out = await read({ requests: [{ path: p, mode: "compact", searchTerm: "hit" }] });
    expect(defined(out.results[0]).content).toBe("2..3:hit(); hit();\n6:hit();");
    expect(defined(out.results[0]).match_count).toBe(3);
  });

  it("search: compact runs in indent-sensitive files stay one labelled line per source line", async () => {
    const p = await fixture("compact-runs.py", "def f():\n    x  =  1\n    return   x\n");
    const out = await read({ requests: [{ path: p, mode: "compact", searchTerm: "x  =", count: 1 }] });
    expect(defined(out.results[0]).content).toBe("1-def f():\n2:    x = 1\n3-    return x");
  });

  it("search: each bundled search applies its own count; any verbatim search makes the file verbatim", async () => {
    const p = await fixture("own-count.ts", "a\nalpha\nb\nc\nd\nbeta\ne\n");
    const out = await read({
      requests: [
        { path: p, mode: "compact", searchTerm: "alpha", count: 1 },
        { path: p, mode: "verbatim", searchTerm: "beta" },
      ],
    });
    expect(out.results).toHaveLength(1);
    expect(defined(out.results[0]).mode_applied).toBe("verbatim");
    expect(defined(out.results[0]).content).toBe("1-a\n2:alpha\n3-b\n6:beta");
  });

  it("search: the same search with different counts is kept once with the larger count", async () => {
    const p = await fixture("dup-count.ts", "a\ntarget\nb\n");
    const out = await read({
      requests: [
        { path: p, mode: "verbatim", searchTerm: "target" },
        { path: p, mode: "verbatim", searchTerm: "target", count: 1 },
      ],
    });
    expect(defined(out.results[0]).searches).toEqual([{ search_term: "target", match_count: 1 }]);
    expect(defined(out.results[0]).content).toBe("1-a\n2:target\n3-b");
  });

  it("searchRegex: pattern matches lines", async () => {
    const p = await fixture("regex-match.ts", "const foo = 1;\nconst bar = 2;\nlet baz = 3;\n");
    const out = await read({ requests: [{ path: p, mode: "verbatim", searchRegex: "^const" }] });
    const r = defined(out.results[0]);
    expect(r.searches).toEqual([{ search_regex: "^const", match_count: 2 }]);
    expect(r.match_count).toBe(2);
    expect(r.content).toContain("const foo");
    expect(r.content).toContain("const bar");
    expect(r.content).not.toContain("let baz");
  });

  it("searchTerm is case-sensitive, single-line and across lines", async () => {
    const p = await fixture("term-case.ts", "Foo\nfoo\nFOO bar\nBaz\n");
    const out = await read({
      requests: [
        { path: p, mode: "verbatim", searchTerm: "foo" },
        { path: p, mode: "verbatim", searchTerm: "FOO bar\nbaz" },
      ],
    });
    const r = defined(out.results[0]);
    expect(r.content).toBe("2:foo");
    expect(defined(r.searches).map(s => s.match_count)).toEqual([1, 0]);
  });

  it("searchRegex: metacharacters work (word boundary, alternation), case-insensitive", async () => {
    const p = await fixture("regex-meta.ts", "fooBar\nfoo\nfooBarBaz\nBAR\n");
    const out = await read({ requests: [{ path: p, mode: "verbatim", searchRegex: "foo\\b|^bar$" }] });
    const r = defined(out.results[0]);
    expect(r.match_count).toBe(2);
    expect(r.content).toBe("2:foo\n4:BAR");
  });

  it("searchTerm is literal: regex metacharacters match themselves", async () => {
    const p = await fixture("literal.ts", "fn(arg)\na.b\naxb\nblocks.push(`${idx + 1}`)\nconst $env = 1;\n");
    const out = await read({
      requests: [
        { path: p, mode: "verbatim", searchTerm: "a.b" },
        { path: p, mode: "verbatim", searchTerm: "fn(" },
        { path: p, mode: "verbatim", searchTerm: "${idx + 1}" },
        { path: p, mode: "verbatim", searchTerm: "$env" },
      ],
    });
    expect(out.results).toHaveLength(1);
    expect(defined(out.results[0]).content).toBe("1:fn(arg)\n2:a.b\n4:blocks.push(`${idx + 1}`)\n5:const $env = 1;");
    expect(defined(defined(out.results[0]).searches).map(s => s.match_count)).toEqual([1, 1, 1, 1]);
  });

  it("searchRegex: invalid pattern yields one unparseable error per request", async () => {
    await fixture("rx_a.ts", "fn(a)\n");
    await fixture("rx_b.ts", "fn(b)\n");
    const out = await read({ requests: [{ path: join(workDir, "rx_*.ts"), mode: "verbatim", searchRegex: "fn(" }] });
    expect(out.results).toHaveLength(1);
    expect(defined(out.results[0]).error?.reason).toBe("unparseable");
    expect(defined(out.results[0]).error?.message).toContain("Invalid regular expression");
  });

  it("same text as searchTerm and searchRegex on one file stays two searches", async () => {
    const p = await fixture("term-vs-regex.ts", "a.b\naxb\n");
    const out = await read({
      requests: [
        { path: p, mode: "verbatim", searchTerm: "a.b" },
        { path: p, mode: "verbatim", searchRegex: "a.b" },
      ],
    });
    expect(out.results).toHaveLength(1);
    expect(defined(out.results[0]).searches).toEqual([{ search_term: "a.b", match_count: 1 }, { search_regex: "a.b", match_count: 2 }]);
    expect(defined(out.results[0]).content).toBe("1:a.b\n2:axb");
  });

  it("schema: searchTerm and searchRegex are mutually exclusive", () => {
    expect(ReadRequest.safeParse({ path: "x.ts", mode: "compact", searchTerm: "a", searchRegex: "a" }).success).toBe(false);
    expect(ReadRequest.safeParse({ path: "x.ts", mode: "compact", searchRegex: "a" }).success).toBe(true);
  });

  it("glob read: expands to one result per matched file", async () => {
    const a = await fixture("glob_a.ts", "a\n");
    const b = await fixture("glob_b.ts", "b\n");
    await fixture("glob_c.txt", "c\n"); // should not match *.ts
    const out = await read({ requests: [{ path: `${workDir}/*.ts`, mode: "verbatim" }] });
    const paths = out.results.map(r => r.path).sort();
    expect(paths).toContain(a);
    expect(paths).toContain(b);
    expect(paths.some(p => p.endsWith(".txt"))).toBe(false);
  });

  it("glob read: verbatim expands to one result per matched file", async () => {
    const a = await fixture("vng_a.ts", "hello\nworld\n");
    const b = await fixture("vng_b.ts", "foo\n");
    const out = await read({ requests: [{ path: `${workDir}/vng_*.ts`, mode: "verbatim" }] });
    const byPath = Object.fromEntries(out.results.map(r => [r.path, r]));
    expect(defined(byPath[a]).mode_applied).toBe("verbatim");
    expect(defined(byPath[a]).content).toBe("hello\nworld\n");
    expect(defined(byPath[b]).mode_applied).toBe("verbatim");
    expect(defined(byPath[b]).content).toBe("foo\n");
  });

  it("folder read: verbatim expands directory to one result per file", async () => {
    const a = await fixture("vnf_a.ts", "alpha\n");
    const b = await fixture("vnf_b.ts", "beta\n");
    const out = await read({ requests: [{ path: workDir, mode: "verbatim" }] });
    const paths = out.results.map(r => r.path);
    expect(paths).toContain(a);
    expect(paths).toContain(b);
    const ra = defined(out.results.find(r => r.path === a));
    expect(ra.mode_applied).toBe("verbatim");
    expect(ra.content).toBe("alpha\n");
  });

  it("folder read: expands to immediate children", async () => {
    const a = await fixture("dir_a.ts", "a\n");
    const b = await fixture("dir_b.ts", "b\n");
    const out = await read({ requests: [{ path: workDir, mode: "verbatim" }] });
    const paths = out.results.map(r => r.path);
    expect(paths).toContain(a);
    expect(paths).toContain(b);
  });

  it("search: CRLF line endings are not part of search output", async () => {
    const p = await fixture("search-crlf.ts", "l1\r\nTARGET\r\nl3\r\n");
    const out = await read({
      requests: [
        { path: p, mode: "verbatim", searchTerm: "TARGET", count: 1 },
        { path: p, mode: "compact", searchTerm: "TARGET", count: 1 },
      ],
    });
    expect(out.results.map(r => r.content)).toEqual(["1-l1\n2:TARGET\n3-l3"]);
    expect(defined(out.results[0]).lines).toBe(3);
  });

  describe("multi-line search", () => {
    const content = "start\nfoo bar\nbaz qux\nmiddle\nfoo bar\nbaz end\nlast\n";

    it("searchTerm with a line break matches across lines and reports the line range", async () => {
      const p = await fixture("ml-term.ts", content);
      const out = await read({ requests: [{ path: p, mode: "verbatim", searchTerm: "bar\nbaz" }] });
      const r = defined(out.results[0]);
      expect(r.match_count).toBe(2);
      expect(r.returned_lines).toBe(4);
      expect(r.content).toBe("2:foo bar\n3:baz qux\n5:foo bar\n6:baz end");
    });

    it("searchTerm with a line break matches CRLF files, with either line ending in the term", async () => {
      const p = await fixture("ml-crlf.ts", "x\r\nFoo\r\nBar\r\n");
      const out = await read({
        requests: [
          { path: p, mode: "verbatim", searchTerm: "Foo\nBar" },
          { path: p, mode: "verbatim", searchTerm: "Foo\r\nBar" },
        ],
      });
      expect(out.results).toHaveLength(1);
      expect(defined(out.results[0]).content).toBe("2:Foo\n3:Bar");
      expect(defined(defined(out.results[0]).searches).map(s => s.match_count)).toEqual([1, 1]);
    });

    it("multi-line matches get context like single-line ones", async () => {
      const p = await fixture("ml-ctx.ts", content);
      const out = await read({ requests: [{ path: p, mode: "compact", searchTerm: "bar\nbaz", count: 1 }] });
      expect(defined(out.results[0]).content).toBe("1..7:start foo bar baz qux middle foo bar baz end last");
    });

    it("compact multi-line match is one line labelled with its range", async () => {
      const p = await fixture("ml-compact.ts", content);
      const out = await read({ requests: [{ path: p, mode: "compact", searchTerm: "middle\nfoo" }] });
      expect(defined(out.results[0]).content).toBe("4..5:middle foo bar");
    });

    it("multi-line searchTerm without a match reports zero matches", async () => {
      const p = await fixture("ml-none.ts", content);
      const out = await read({ requests: [{ path: p, mode: "verbatim", searchTerm: "qux\nlast" }] });
      expect(defined(out.results[0]).match_count).toBe(0);
    });

    it("searchRegex with \\n matches across lines; ^ and $ keep their line meaning", async () => {
      const p = await fixture("ml-regex.ts", content);
      const out = await read({
        requests: [
          { path: p, mode: "verbatim", searchRegex: "bar\\nbaz" },
          { path: p, mode: "verbatim", searchRegex: "^middle$\\n^foo" },
        ],
      });
      expect(defined(out.results[0]).content).toBe("2:foo bar\n3:baz qux\n4:middle\n5:foo bar\n6:baz end");
      expect(defined(defined(out.results[0]).searches).map(s => s.match_count)).toEqual([2, 1]);
    });

    it("searchRegex without \\n stays line-based; an escaped backslash before n is not a line break", async () => {
      const p = await fixture("ml-regex-line.ts", "foo bar\nbaz\npath a\\nb\n");
      const out = await read({
        requests: [
          { path: p, mode: "verbatim", searchRegex: "bar\\sbaz" },
          { path: p, mode: "verbatim", searchRegex: "a\\\\nb" },
        ],
      });
      expect(defined(defined(out.results[0]).searches).map(s => s.match_count)).toEqual([0, 1]);
      expect(defined(out.results[0]).content).toBe("3:path a\\nb");
    });
  });

  it("search: a one-line compact window uses the single-line label", async () => {
    const p = await fixture("one-line.ts", "only TARGET\n");
    const out = await read({ requests: [{ path: p, mode: "compact", searchTerm: "TARGET", count: 2 }] });
    expect(defined(out.results[0]).content).toBe("1:only TARGET");
  });

  it("search: compact context block is one line with its source range", async () => {
    const p = await fixture("compact-ctx.ts", "const a = 1;\nconst target = 2;\nconst c = 3;\n");
    const out = await read({ requests: [{ path: p, mode: "compact", searchTerm: "target", count: 1 }] });
    expect(defined(out.results[0]).content).toBe("1..3:const a = 1; const target = 2; const c = 3;");
  });

  it("search: match blocks use absolute file line numbers", async () => {
    const p = await fixture("search-numbered.ts", "line1\nline2\nline3\nTARGET\nline5\nline6\n");
    const out = await read({ requests: [{ path: p, mode: "verbatim", searchTerm: "TARGET", count: 1 }] });
    const r = defined(out.results[0]);
    expect(r.match_count).toBe(1);
    expect(r.content).toBe("3-line3\n4:TARGET\n5-line5");
  });

  it("search: compact mode collapses content in match blocks", async () => {
    const p = await fixture("search-compact.ts", "const   a   =   1;\nconst b = 2;\nconst   c   =   3;\n");
    const out = await read({ requests: [{ path: p, mode: "compact", searchTerm: "const b" }] });
    const r = defined(out.results[0]);
    expect(r.match_count).toBe(1);
    expect(r.content).toContain("2:const b");
    expect(r.content).toContain("const b = 2;");
  });

  it("search + glob: searchTerm applies to each file matched by glob", async () => {
    const a = await fixture("sg_a.ts", "alpha beta gamma\n");
    const b = await fixture("sg_b.ts", "delta epsilon\n");
    const out = await read({ requests: [{ path: `${workDir}/sg_*.ts`, mode: "verbatim", searchTerm: "beta" }] });
    const byPath = Object.fromEntries(out.results.map(r => [r.path, r]));
    expect(defined(byPath[a]).match_count).toBe(1);
    expect(defined(byPath[b]).match_count).toBe(0);
  });
});

describe("deduplication", () => {
  it("search: identical requests collapse to one result", async () => {
    const p = await fixture("dedup_search_dup.ts", "foo\nbar\n");
    const out = await read({
      requests: [
        { path: p, mode: "verbatim", searchTerm: "foo" },
        { path: p, mode: "verbatim", searchTerm: "foo" },
      ],
    });
    expect(out.results).toHaveLength(1);
    expect(defined(out.results[0]).match_count).toBe(1);
  });

  it("search: different searches on one file bundle into one result in line order", async () => {
    const p = await fixture("dedup_search_terms.ts", "bar\nfoo\nfoo bar\n");
    const out = await read({
      requests: [
        { path: p, mode: "verbatim", searchTerm: "foo" },
        { path: p, mode: "compact", searchTerm: "bar" },
        { path: p, mode: "verbatim", searchTerm: "foo" },
      ],
    });
    expect(out.results).toHaveLength(1);
    const r = defined(out.results[0]);
    expect(r.mode_applied).toBe("verbatim");
    expect(r.content).toBe("1:bar\n2:foo\n3:foo bar");
    expect(r.match_count).toBe(3);
    expect(r.searches).toEqual([{ search_term: "foo", match_count: 2 }, { search_term: "bar", match_count: 2 }]);
  });


  it("search: same file same searchTerm different mode coalesces to verbatim", async () => {
    const p = await fixture("dedup_search_mode.ts", "foo\nbar\n");
    const out = await read({
      requests: [
        { path: p, mode: "verbatim", searchTerm: "foo" },
        { path: p, mode: "compact", searchTerm: "foo" },
      ],
    });
    expect(out.results).toHaveLength(1);
    expect(defined(out.results[0]).mode_applied).toBe("verbatim");
    expect(defined(out.results[0]).match_count).toBe(1);
  });

  it("range: duplicate full-file requests collapse to one", async () => {
    const p = await fixture("dedup_range_full.ts", "L1\nL2\nL3\n");
    const out = await read({
      requests: [
        { path: p, mode: "compact" },
        { path: p, mode: "compact" },
      ],
    });
    expect(out.results).toHaveLength(1);
  });

  it("range: full-file subsumes partial slice", async () => {
    const p = await fixture("dedup_range_subsume.ts", "L1\nL2\nL3\nL4\nL5\n");
    const out = await read({
      requests: [
        { path: p, mode: "verbatim" },
        { path: p, mode: "verbatim", offset: 2, count: 2 },
      ],
    });
    expect(out.results).toHaveLength(1);
    expect(defined(out.results[0]).returned_lines).toBe(5);
  });

  it("range: count=0 slice is subsumed like a full read", async () => {
    const p = await fixture("dedup_range_count0.ts", "L1\nL2\nL3\n");
    const out = await read({
      requests: [
        { path: p, mode: "verbatim", count: 0 },
        { path: p, mode: "verbatim", offset: 2, count: 1 },
      ],
    });
    expect(out.results).toHaveLength(1);
    expect(defined(out.results[0]).returned_lines).toBe(3);
  });

  it("search: count=0 and unset count deduplicate", async () => {
    const p = await fixture("dedup_search_count0.ts", "a\ntarget\n");
    const out = await read({
      requests: [
        { path: p, mode: "verbatim", searchTerm: "target", count: 0 },
        { path: p, mode: "verbatim", searchTerm: "target" },
      ],
    });
    expect(out.results).toHaveLength(1);
  });

  it("range: overlapping slices merge to union range", async () => {
    const p = await fixture("dedup_range_overlap.ts", "L1\nL2\nL3\nL4\nL5\nL6\nL7\nL8\nL9\nL10\n");
    const out = await read({
      requests: [
        { path: p, mode: "verbatim", offset: 1, count: 6 },
        { path: p, mode: "verbatim", offset: 4, count: 6 },
      ],
    });
    expect(out.results).toHaveLength(1);
    expect(defined(out.results[0]).returned_lines).toBe(9);
    expect(defined(out.results[0]).content).toContain("L1");
    expect(defined(out.results[0]).content).toContain("L9");
  });

  it("range: adjacent slices merge", async () => {
    const p = await fixture("dedup_range_adj.ts", "L1\nL2\nL3\nL4\nL5\nL6\nL7\nL8\n");
    const out = await read({
      requests: [
        { path: p, mode: "verbatim", offset: 1, count: 4 },
        { path: p, mode: "verbatim", offset: 5, count: 4 },
      ],
    });
    expect(out.results).toHaveLength(1);
    expect(defined(out.results[0]).returned_lines).toBe(8);
  });

  it("range: non-overlapping slices stay separate", async () => {
    const p = await fixture("dedup_range_sep.ts", "L1\nL2\nL3\nL4\nL5\nL6\nL7\nL8\nL9\nL10\n");
    const out = await read({
      requests: [
        { path: p, mode: "verbatim", offset: 1, count: 3 },
        { path: p, mode: "verbatim", offset: 7, count: 3 },
      ],
    });
    expect(out.results).toHaveLength(2);
    expect(defined(out.results[0]).returned_lines).toBe(3);
    expect(defined(out.results[1]).returned_lines).toBe(3);
  });

  it("mode: mixed compact+verbatim coalesces to verbatim", async () => {
    const p = await fixture("dedup_mode_mix.ts", "const   a = 1;\n");
    const out = await read({
      requests: [
        { path: p, mode: "compact" },
        { path: p, mode: "verbatim" },
      ],
    });
    expect(out.results).toHaveLength(1);
    expect(defined(out.results[0]).mode_applied).toBe("verbatim");
    expect(defined(out.results[0]).content).toBe("const   a = 1;\n");
  });

  it("mode: verbatim slices with no overlap stay verbatim", async () => {
    const p = await fixture("dedup_mode_vn.ts", "L1\nL2\nL3\nL4\nL5\nL6\nL7\nL8\nL9\nL10\n");
    const out = await read({
      requests: [
        { path: p, mode: "verbatim", offset: 1, count: 3 },
        { path: p, mode: "verbatim", offset: 7, count: 3 },
      ],
    });
    expect(out.results).toHaveLength(2);
    expect(defined(out.results[0]).mode_applied).toBe("verbatim");
    expect(defined(out.results[1]).mode_applied).toBe("verbatim");
  });

  it("mode: verbatim slices merged to full-file stays verbatim", async () => {
    const p = await fixture("dedup_mode_vn_full.ts", "L1\nL2\nL3\nL4\nL5\n");
    // offset:3 with no count = [3, Infinity]; offset:1,count:4 = [1,4]; merged = [1, Infinity]
    const out = await read({
      requests: [
        { path: p, mode: "verbatim", offset: 1, count: 4 },
        { path: p, mode: "verbatim", offset: 3 },
      ],
    });
    expect(out.results).toHaveLength(1);
    expect(defined(out.results[0]).mode_applied).toBe("verbatim");
    expect(defined(out.results[0]).returned_lines).toBe(5);
  });

  it("same file via symlink deduplicates", async () => {
    const p = await fixture("symlink_target.ts", "hello\n");
    const link = join(workDir, "symlink_link.ts");
    try {
      await symlink(p, link);
    } catch {
      return; // symlink creation not supported on this platform/config
    }
    const out = await read({
      requests: [
        { path: p, mode: "verbatim" },
        { path: link, mode: "verbatim" },
      ],
    });
    expect(out.results).toHaveLength(1);
    expect(defined(out.results[0]).content).toBe("hello\n");
  });

  it("glob + explicit: same resolved path deduplicates", async () => {
    const p = await fixture("dedup_glob_explicit.ts", "hello\n");
    const out = await read({
      requests: [
        { path: `${workDir}/dedup_glob_explicit.ts`, mode: "verbatim" },
        { path: p, mode: "verbatim" },
      ],
    });
    expect(out.results).toHaveLength(1);
  });

  it("different files: not merged", async () => {
    const a = await fixture("dedup_diff_a.ts", "A\n");
    const b = await fixture("dedup_diff_b.ts", "B\n");
    const out = await read({
      requests: [
        { path: a, mode: "verbatim" },
        { path: b, mode: "verbatim" },
      ],
    });
    expect(out.results).toHaveLength(2);
  });

  it("errors pass through alongside deduped ok results", async () => {
    const p = await fixture("dedup_err_ok.ts", "hi\n");
    const missing = join(workDir, "dedup_missing.ts");
    const out = await read({
      requests: [
        { path: missing, mode: "verbatim" },
        { path: p, mode: "verbatim" },
        { path: p, mode: "verbatim" },
      ],
    });
    expect(out.results).toHaveLength(2);
    expect(out.results.filter(r => r.error?.reason === "not_found")).toHaveLength(1);
    expect(out.results.filter(r => !r.error)).toHaveLength(1);
  });
});
