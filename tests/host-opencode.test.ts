import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  getOpenCodeSubagentDetail,
  listOpenCodeSubagents,
} from "../src/adapters/host-opencode.js";

const tempDirs: string[] = [];

function makeTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "bb-subagents-oc-"));
  tempDirs.push(dir);
  return join(dir, "opencode.db");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("host-opencode adapter", () => {
  it("reads depth-1 and depth-2 child sessions from session_v2 + session_part and ignores shell jobs", async () => {
    const dbPath = makeTempDbPath();
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        title TEXT,
        agent TEXT,
        model TEXT,
        tokens_input INTEGER,
        tokens_output INTEGER,
        tokens_cache_read INTEGER,
        time_created INTEGER,
        time_updated INTEGER,
        time_busy INTEGER,
        time_idle INTEGER
      );
      CREATE TABLE session_part (
        message_id TEXT,
        session_id TEXT,
        ordinal INTEGER,
        type TEXT,
        call_id TEXT,
        time_created INTEGER,
        time_updated INTEGER,
        data TEXT
      );
      CREATE TABLE job (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        kind TEXT,
        status TEXT
      );
    `);

    const parentId = "ses_parent_1";
    const child1 = "ses_child_1";
    const child2 = "ses_child_2";

    db.prepare(
      `INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(parentId, null, "Main session", "build", "deepseek-r1", 0, 0, 0, 1796000000000, 1796000010000, null, 1796000010000);

    db.prepare(
      `INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(child1, parentId, "Review Codex plugin", "explore", JSON.stringify({ id: "deepseek-v4.1-flash", providerID: "opencode-go" }), 4000, 900, 1200, 1796000001000, 1796000009000, 1796000002000, 1796000009000);

    db.prepare(
      `INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(child2, child1, "Nested deep check", "explore", "deepseek-r1", 500, 100, 0, 1796000003000, 1796000008000, 1796000008000, 1796000004000);

    db.prepare(`INSERT INTO job VALUES (?, ?, ?, ?)`).run(
      "job-shell-1",
      parentId,
      "shell",
      "running",
    );

    const insertPart = db.prepare(
      `INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertPart.run(
      "m1",
      child1,
      1,
      "reasoning",
      null,
      1796000002000,
      1796000003000,
      JSON.stringify({ type: "reasoning", text: "Checking plan and diff first." }),
    );
    insertPart.run(
      "m1",
      child1,
      2,
      "tool",
      "call_1",
      1796000003000,
      1796000004000,
      JSON.stringify({
        type: "tool",
        id: "call_1",
        name: "read",
        state: {
          status: "completed",
          input: { path: "server.ts" },
          output: "export default function plugin() {}",
        },
      }),
    );
    insertPart.run(
      "m1",
      child1,
      3,
      "text",
      null,
      1796000008000,
      1796000009000,
      JSON.stringify({ type: "text", text: "Review finished with 0 blockers." }),
    );
    insertPart.run(
      "m2",
      child2,
      1,
      "reasoning",
      null,
      1796000004000,
      1796000005000,
      JSON.stringify({ type: "reasoning", text: "Checking nested file..." }),
    );
    db.close();

    const list = await listOpenCodeSubagents(parentId, { dbPath });
    expect(list.warning).toBeNull();
    expect(list.summaries).toHaveLength(1);
    const s = list.summaries[0]!;
    expect(s.id).toBe(child1);
    expect(s.title).toBe("Review Codex plugin");
    expect(s.model).toBe("deepseek-v4.1-flash");
    expect(s.status).toBe("completed");
    expect(s.childCount).toBe(1);
    expect(s.runningChildCount).toBe(1);
    expect(s.tokens).toEqual({ input: 4000, output: 900, cacheRead: 1200 });

    const { detail } = await getOpenCodeSubagentDetail(parentId, child1, { dbPath });
    expect(detail).not.toBeNull();
    expect(detail!.children).toHaveLength(1);
    expect(detail!.children[0]!.id).toBe(child2);
    expect(detail!.children[0]!.status).toBe("running");
    expect(detail!.steps.some((st) => st.thinking?.includes("Checking plan"))).toBe(true);
    expect(detail!.steps.flatMap((st) => st.toolCalls)[0]!.name).toBe("read");
    expect(detail!.finalOutput).toContain("Review finished with 0 blockers.");

    const { detail: nestedDetail } = await getOpenCodeSubagentDetail(parentId, child2, { dbPath });
    expect(nestedDetail).not.toBeNull();
    expect(nestedDetail!.summary.parentId).toBe(child1);
    expect(nestedDetail!.steps[0]!.thinking).toBe("Checking nested file...");

    const { detail: unrelated } = await getOpenCodeSubagentDetail(parentId, "ses_unrelated", {
      dbPath,
    });
    expect(unrelated).toBeNull();
  });

  it("falls back to legacy session + part tables cleanly", async () => {
    const dbPath = makeTempDbPath();
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        title TEXT,
        agent TEXT,
        model TEXT,
        time_created INTEGER,
        time_updated INTEGER
      );
      CREATE TABLE part (
        id TEXT,
        message_id TEXT,
        session_id TEXT,
        time_created INTEGER,
        time_updated INTEGER,
        data TEXT
      );
    `);
    db.prepare(`INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      "ses_legacy_child",
      "ses_legacy_parent",
      "Legacy Explore",
      "explore",
      "gpt-5",
      1796000001000,
      1796000005000,
    );
    db.prepare(`INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)`).run(
      "p1",
      "m1",
      "ses_legacy_child",
      1796000002000,
      1796000003000,
      JSON.stringify({ type: "text", text: "Legacy result" }),
    );
    db.close();

    const list = await listOpenCodeSubagents("ses_legacy_parent", { dbPath });
    expect(list.summaries).toHaveLength(1);
    expect(list.summaries[0]!.title).toBe("Legacy Explore");
    const { detail } = await getOpenCodeSubagentDetail(
      "ses_legacy_parent",
      "ses_legacy_child",
      { dbPath },
    );
    expect(detail?.finalOutput).toBe("Legacy result");
  });

  it("degrades gracefully when opencode.db is missing (Review Focus #3)", async () => {
    const list = await listOpenCodeSubagents("ses_missing", {
      dbPath: "/nonexistent/path/opencode.db",
    });
    expect(list.summaries).toEqual([]);
    expect(list.warning).toBeNull();
  });

  it("handles minimal legacy session table lacking optional agent/model/token columns", async () => {
    const dbPath = makeTempDbPath();
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        title TEXT,
        time_created INTEGER,
        time_updated INTEGER
      );
      CREATE TABLE part (
        message_id TEXT,
        session_id TEXT,
        time_created INTEGER,
        data TEXT
      );
    `);
    db.prepare(`INSERT INTO session VALUES (?, ?, ?, ?, ?)`).run(
      "ses_min_child",
      "ses_min_parent",
      "Minimal Child",
      1796000001000,
      1796000005000,
    );
    db.prepare(`INSERT INTO part VALUES (?, ?, ?, ?)`).run(
      "m1",
      "ses_min_child",
      1796000002000,
      JSON.stringify({ type: "reasoning", text: "Minimal thinking" }),
    );
    db.close();

    const list = await listOpenCodeSubagents("ses_min_parent", { dbPath });
    expect(list.warning).toBeNull();
    expect(list.summaries).toHaveLength(1);
    expect(list.summaries[0]!.title).toBe("Minimal Child");
    const detail = await getOpenCodeSubagentDetail(
      "ses_min_parent",
      "ses_min_child",
      { dbPath },
    );
    expect(detail.detail?.steps[0]?.thinking).toBe("Minimal thinking");
    expect(detail.warning).toBeNull();
  });
});
