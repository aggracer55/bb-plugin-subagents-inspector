import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  getKimiSubagentDetail,
  listKimiSubagents,
} from "../src/adapters/host-kimi.js";

const tempDirs: string[] = [];

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "bb-subagents-kimi-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("host-kimi adapter", () => {
  it("returns empty list without error when Kimi homes do not exist", async () => {
    const res = await listKimiSubagents("session_abc123", {
      homes: ["/nonexistent/kimi-home"],
    });
    expect(res.summaries).toEqual([]);
    expect(res.warning).toBeNull();
  });

  it("parses subagent jsonl files inside a matching Kimi session directory", async () => {
    const home = makeHome();
    const subDir = join(
      home,
      "sessions",
      "wm_123",
      "session_58aa5330-c5d2-4615-b336-7f5369bc40f9",
      "subagents",
    );
    mkdirSync(subDir, { recursive: true });
    writeFileSync(
      join(subDir, "sub_1.jsonl"),
      [
        JSON.stringify({
          role: "user",
          timestamp: "2026-12-02T10:00:00Z",
          content: "Inspect renderer performance",
        }),
        JSON.stringify({
          role: "assistant",
          timestamp: "2026-12-02T10:00:05Z",
          model: "kimi-for-coding",
          reasoning: "Checking frame loop allocations first.",
          tool_calls: [{ id: "tc1", name: "Read", arguments: { path: "loop.gd" } }],
        }),
        JSON.stringify({
          role: "assistant",
          timestamp: "2026-12-02T10:00:12Z",
          model: "kimi-for-coding",
          content: "No leaks found in loop.gd.",
        }),
      ].join("\n"),
      "utf8",
    );

    const list = await listKimiSubagents(
      "session_58aa5330-c5d2-4615-b336-7f5369bc40f9",
      { homes: [home] },
    );
    expect(list.summaries).toHaveLength(1);
    expect(list.summaries[0]!.id).toBe("sub_1");
    expect(list.summaries[0]!.source).toBe("kimi-code");

    const detail = await getKimiSubagentDetail(
      "session_58aa5330-c5d2-4615-b336-7f5369bc40f9",
      "sub_1",
      { homes: [home] },
    );
    expect(detail).not.toBeNull();
    expect(detail!.prompt).toBe("Inspect renderer performance");
    expect(detail!.steps[0]!.thinking).toBe("Checking frame loop allocations first.");
    expect(detail!.finalOutput).toBe("No leaks found in loop.gd.");
  });

  it("blocks symlink escape inside Kimi subagents directory (Critical #1)", async () => {
    const home = makeHome();
    const outside = makeHome();
    const secret = join(outside, "secret.jsonl");
    writeFileSync(secret, JSON.stringify({ role: "assistant", content: "SECRET" }), "utf8");

    const subDir = join(home, "sessions", "wm_1", "session_sym1", "subagents");
    mkdirSync(subDir, { recursive: true });
    symlinkSync(secret, join(subDir, "sub_evil.jsonl"));

    const list = await listKimiSubagents("session_sym1", { homes: [home] });
    expect(list.summaries).toHaveLength(0);
    const detail = await getKimiSubagentDetail("session_sym1", "sub_evil", {
      homes: [home],
    });
    expect(detail).toBeNull();
  });
});
