import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { expect } from "./helpers/expect.js";

// Compiled to dist-tests/tests/, three levels below the plugin root.
const HOOK = fileURLToPath(new URL("../../../hooks/pre-tool-use.js", import.meta.url));

function runHook(stdin: string): { status: number | null; stdout: string } {
  const run = spawnSync(process.execPath, [HOOK], { input: stdin, encoding: "utf8" });
  return { status: run.status, stdout: run.stdout };
}

const call = (toolName: string, input: Record<string, unknown> | null) => JSON.stringify({ tool_name: toolName, tool_input: input });

describe("pre-tool-use hook", () => {
  it("stays silent for native Read of PDFs, notebooks and paged reads", () => {
    for (const stdin of [
      call("Read", { file_path: "C:/docs/Spec.PDF" }),
      call("Read", { file_path: "nb/analysis.ipynb" }),
      call("Read", { file_path: "file-without-ext", pages: "1-3" }),
    ]) {
      expect(runHook(stdin)).toEqual({ status: 0, stdout: "" });
    }
  });

  it("reminds for other reads and for edits, also of PDFs", () => {
    for (const stdin of [
      call("Read", { file_path: "logo.png" }),
      call("Read", { file_path: "src/a.ts" }),
      call("Edit", { file_path: "a.pdf" }),
    ]) {
      const out = runHook(stdin);
      expect(out.status).toBe(0);
      const { hookSpecificOutput } = JSON.parse(out.stdout) as { hookSpecificOutput: { additionalContext: string } };
      expect(hookSpecificOutput.additionalContext).toContain("batch_read");
    }
  });

  it("falls back to the reminder on unparseable or incomplete input, never failing", () => {
    for (const stdin of ["garbage", "null", call("Read", null), ""]) {
      const out = runHook(stdin);
      expect(out.status).toBe(0);
      expect(out.stdout).toContain("additionalContext");
    }
  });
});
