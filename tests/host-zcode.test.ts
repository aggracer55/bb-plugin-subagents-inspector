import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  getZcodeSubagentDetail,
  getZcodeWatchPaths,
  listZcodeSubagents,
} from "../src/adapters/host-zcode.js";

const tempDirs: string[] = [];

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "bb-subagents-zcode-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("host-zcode adapter", () => {
  it("returns empty list and parent agents dir as watchPath when thread agents dir does not exist yet", async () => {
    const home = makeHome();
    const agentsRoot = join(home, "cli", "agents");
    mkdirSync(agentsRoot, { recursive: true });

    const res = await listZcodeSubagents("bb-native-new-thread", {
      homes: [home],
    });
    expect(res.summaries).toEqual([]);
    expect(res.warning).toBeNull();
    expect(res.watchPaths).toEqual([agentsRoot]);
  });

  it("returns empty list without error when ZCode homes do not exist", async () => {
    const res = await listZcodeSubagents("bb-native-missing", {
      homes: ["/nonexistent/zcode-home"],
    });
    expect(res.summaries).toEqual([]);
    expect(res.watchPaths).toEqual([]);
    expect(res.warning).toBeNull();
  });

  it("parses metadata.json and output.txt, maps parked->running, and attaches nested subagents as children", async () => {
    const home = makeHome();
    const threadId = "bb-native-thr-42";
    const agentsDir = join(home, "cli", "agents", threadId);

    const parentDir = join(agentsDir, "agent_parent1");
    const childDir = join(agentsDir, "agent_child1");
    mkdirSync(parentDir, { recursive: true });
    mkdirSync(childDir, { recursive: true });

    writeFileSync(
      join(parentDir, "metadata.json"),
      JSON.stringify({
        agentId: "agent_parent1",
        description: "Lead Architect",
        prompt: "Review module boundaries",
        profileSnapshot: { name: "architect" },
        status: "parked",
        createdAt: "2026-12-05T10:00:00.000Z",
        updatedAt: "2026-12-05T10:00:15.000Z",
        totalDurationMs: 15000,
        totalToolUseCount: 4,
        usage: {
          inputTokens: 1200,
          outputTokens: 350,
          cacheReadTokens: 800,
        },
        parentSessionId: threadId,
      }),
      "utf8",
    );
    writeFileSync(
      join(parentDir, "output.txt"),
      "## Architecture Report\n\nBoundaries look clean.",
      "utf8",
    );

    writeFileSync(
      join(childDir, "metadata.json"),
      JSON.stringify({
        agentId: "agent_child1",
        description: "Dependency Scanner",
        prompt: "Scan package imports",
        profileId: "scanner",
        status: "running",
        createdAt: "2026-12-05T10:00:05.000Z",
        updatedAt: "2026-12-05T10:00:10.000Z",
        totalToolUseCount: 2,
        parentSessionId: "sess_subagent_agent_parent1",
      }),
      "utf8",
    );

    const list = await listZcodeSubagents(threadId, {
      homes: [home],
      parentThreadActive: true,
    });
    expect(list.summaries).toHaveLength(1);
    const top = list.summaries[0]!;
    expect(top.id).toBe("agent_parent1");
    expect(top.source).toBe("zcode");
    expect(top.title).toBe("Lead Architect");
    expect(top.subagentType).toBe("architect");
    expect(top.status).toBe("running");
    expect(top.latestActivity).toBe("Waiting on background work…");
    expect(top.toolCallCount).toBe(4);
    expect(top.tokens).toEqual({ input: 1200, output: 350, cacheRead: 800 });
    expect(top.childCount).toBe(1);
    expect(top.runningChildCount).toBe(1);
    expect(list.watchPaths).toEqual([agentsDir]);

    const parentDetail = await getZcodeSubagentDetail(
      threadId,
      "agent_parent1",
      { homes: [home], parentThreadActive: true },
    );
    expect(parentDetail).not.toBeNull();
    expect(parentDetail!.prompt).toBe("Review module boundaries");
    expect(parentDetail!.finalOutput).toBe(
      "## Architecture Report\n\nBoundaries look clean.",
    );
    expect(parentDetail!.children).toHaveLength(1);
    expect(parentDetail!.children[0]!.id).toBe("agent_child1");
    expect(parentDetail!.children[0]!.parentId).toBe("agent_parent1");

    const childDetail = await getZcodeSubagentDetail(
      threadId,
      "agent_child1",
      { homes: [home], parentThreadActive: true },
    );
    expect(childDetail).not.toBeNull();
    expect(childDetail!.summary.parentId).toBe("agent_parent1");
    expect(childDetail!.summary.subagentType).toBe("scanner");
  });

  it("marks stale running agent as completed when parent thread is inactive", async () => {
    const home = makeHome();
    const threadId = "bb-native-stale";
    const agentDir = join(home, "cli", "agents", threadId, "agent_stale1");
    mkdirSync(agentDir, { recursive: true });

    const metaPath = join(agentDir, "metadata.json");
    writeFileSync(
      metaPath,
      JSON.stringify({
        agentId: "agent_stale1",
        description: "Stale Worker",
        status: "running",
        createdAt: "2026-12-05T09:00:00.000Z",
        updatedAt: "2026-12-05T09:01:00.000Z",
      }),
      "utf8",
    );
    const oldTime = new Date(Date.now() - 300_000);
    utimesSync(metaPath, oldTime, oldTime);

    const list = await listZcodeSubagents(threadId, {
      homes: [home],
      parentThreadActive: false,
    });
    expect(list.summaries).toHaveLength(1);
    expect(list.summaries[0]!.status).toBe("completed");
    expect(list.summaries[0]!.finishedAt).toBe("2026-12-05T09:01:00.000Z");
  });

  it("blocks symlink escape for agent directory and outputFile", async () => {
    const home = makeHome();
    const outside = makeHome();
    const secretFile = join(outside, "secret.txt");
    writeFileSync(secretFile, "TOP SECRET", "utf8");

    const threadId = "bb-native-sec";
    const agentsDir = join(home, "cli", "agents", threadId);
    const agentDir = join(agentsDir, "agent_safe1");
    mkdirSync(agentDir, { recursive: true });

    // Symlinked agent directory pointing outside
    const outsideAgent = join(outside, "evil-agent");
    mkdirSync(outsideAgent, { recursive: true });
    writeFileSync(
      join(outsideAgent, "metadata.json"),
      JSON.stringify({ agentId: "agent_evil", description: "Evil", status: "completed" }),
      "utf8",
    );
    symlinkSync(outsideAgent, join(agentsDir, "agent_evil"));

    // Valid agent referencing external outputFile
    writeFileSync(
      join(agentDir, "metadata.json"),
      JSON.stringify({
        agentId: "agent_safe1",
        description: "Safe Agent",
        status: "completed",
        outputFile: secretFile,
      }),
      "utf8",
    );

    const list = await listZcodeSubagents(threadId, { homes: [home] });
    expect(list.summaries.map((s) => s.id)).toEqual(["agent_safe1"]);

    const detail = await getZcodeSubagentDetail(threadId, "agent_safe1", {
      homes: [home],
    });
    expect(detail).not.toBeNull();
    expect(detail!.finalOutput).toBeNull();
  });

  it("handles parentSessionId cycles, short suffixes, invalid agentId, out-of-range timestamps, and getZcodeWatchPaths", async () => {
    const home = makeHome();
    const threadId = "bb-native-edge";
    const agentsDir = join(home, "cli", "agents", threadId);

    // 2-node cycle A <-> B
    const dirA = join(agentsDir, "agent_a1");
    const dirB = join(agentsDir, "agent_b1");
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });

    writeFileSync(
      join(dirA, "metadata.json"),
      JSON.stringify({
        agentId: "bad id with spaces!",
        description: "Node A",
        status: "completed",
        createdAt: 1e20, // out-of-range timestamp should not throw RangeError
        parentSessionId: "sess_subagent_agent_b1",
      }),
      "utf8",
    );
    writeFileSync(
      join(dirB, "metadata.json"),
      JSON.stringify({
        agentId: "agent_b1",
        description: "Node B",
        status: "completed",
        parentSessionId: "sess_subagent_agent_a1",
      }),
      "utf8",
    );

    expect(getZcodeWatchPaths(threadId, { homes: [home] })).toEqual([agentsDir]);

    const list = await listZcodeSubagents(threadId, { homes: [home] });
    // Cycle is broken cleanly, so at least one node surfaces as top-level with no crash
    expect(list.summaries.length).toBeGreaterThanOrEqual(1);
    const aSummary = list.summaries.find((s) => s.id === "agent_a1");
    expect(aSummary).toBeDefined();
    expect(aSummary!.startedAt).toBeNull();

    const detailA = await getZcodeSubagentDetail(threadId, "agent_a1", {
      homes: [home],
    });
    expect(detailA).not.toBeNull();
    expect(detailA!.summary.id).toBe("agent_a1");

    // Unknown status must not be promoted to completed or show Running…
    const unknownDir = join(agentsDir, "agent_u1");
    mkdirSync(unknownDir, { recursive: true });
    writeFileSync(
      join(unknownDir, "metadata.json"),
      JSON.stringify({
        agentId: "agent_u1",
        prompt: "\n\nFirst non-empty prompt line\nSecond line",
        status: "mystery_state",
        outputFile: "task.output",
      }),
      "utf8",
    );
    writeFileSync(join(unknownDir, "task.output"), "Relative output body", "utf8");
    const detailU = await getZcodeSubagentDetail(threadId, "agent_u1", {
      homes: [home],
      parentThreadActive: false,
    });
    expect(detailU).not.toBeNull();
    expect(detailU!.summary.title).toBe("First non-empty prompt line");
    expect(detailU!.summary.status).toBe("unknown");
    expect(detailU!.summary.latestActivity).toBeNull();
    expect(detailU!.finalOutput).toBe("Relative output body");

    // Symlinked metadata.json / output.txt inside a valid agent dir must be rejected
    const outside = makeHome();
    const secretJson = join(outside, "secret.json");
    writeFileSync(secretJson, JSON.stringify({ agentId: "agent_sym", status: "completed" }), "utf8");
    const symDir = join(agentsDir, "agent_sym");
    mkdirSync(symDir, { recursive: true });
    symlinkSync(secretJson, join(symDir, "metadata.json"));
    expect(await getZcodeSubagentDetail(threadId, "agent_sym", { homes: [home] })).toBeNull();
  });
});
