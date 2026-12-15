import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import hostEntry from "../host.js";

const tempDirs: string[] = [];

function makeBrainRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "bb-subagents-host-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env["AGY_APP_DATA_DIR"];
  delete process.env["ZCODE_HOME"];
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("host.ts entry", () => {
  it("dispatches listHostSubagents and getHostSubagentDetail for agy", async () => {
    const appData = makeBrainRoot();
    process.env["AGY_APP_DATA_DIR"] = appData;
    const brainRoot = join(appData, "brain");
    const parentId = "3c184c7f-cb43-4025-a9f7-a466b7febe12";
    const subId = "f7cb57f3-1a95-401c-bc84-0b612b08fc94";

    const parentLogs = join(brainRoot, parentId, ".system_generated", "logs");
    const subLogs = join(brainRoot, subId, ".system_generated", "logs");
    mkdirSync(parentLogs, { recursive: true });
    mkdirSync(subLogs, { recursive: true });

    const subTranscript = join(subLogs, "transcript.jsonl");
    writeFileSync(
      subTranscript,
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-02T10:00:05Z",
        model: "gemini-4-hydrogen-tiered-high",
        thinking: "Checking files",
        content: "Done checking",
      }) + "\n",
      "utf8",
    );
    writeFileSync(
      join(parentLogs, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-02T10:00:00Z",
          tool_calls: [{ name: "invoke_subagent", args: { Role: "\"Host Reviewer\"" } }],
        }),
        JSON.stringify({
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-02T10:00:01Z",
          content: `{"conversationId":"${subId}","logAbsoluteUri":"file://${subTranscript}"}`,
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const harness = experimental_createHostEntryHarness(hostEntry);
    try {
      const list = await harness.experimental_call("listHostSubagents", {
        providerKind: "agy",
        providerThreadId: parentId,
      });
      expect(list.summaries).toHaveLength(1);
      expect(list.summaries[0]!.title).toBe("Host Reviewer");

      const detail = await harness.experimental_call("getHostSubagentDetail", {
        providerKind: "agy",
        providerThreadId: parentId,
        subagentId: subId,
      });
      expect(detail.detail).not.toBeNull();
      expect(detail.detail!.steps[0]!.thinking).toBe("Checking files");
    } finally {
      await harness.experimental_dispose();
    }
  });

  it("registers native watches on watchHostThread, emits changed signal, and cleans up on unwatch/dispose (Review Focus #4)", async () => {
    const appData = makeBrainRoot();
    process.env["AGY_APP_DATA_DIR"] = appData;
    const parentId = "3c184c7f-cb43-4025-a9f7-a466b7febe12";
    const parentLogs = join(appData, "brain", parentId, ".system_generated", "logs");
    mkdirSync(parentLogs, { recursive: true });
    writeFileSync(join(parentLogs, "transcript.jsonl"), "", "utf8");

    const activeWatches: Array<{
      rootPath: string;
      disposed: boolean;
      listener: (event: unknown) => Promise<void> | void;
    }> = [];

    const harness = experimental_createHostEntryHarness(hostEntry, {
      experimental_watch: async (options, listener) => {
        const entry = {
          rootPath: options.rootPath,
          disposed: false,
          listener: listener as (event: unknown) => Promise<void> | void,
        };
        activeWatches.push(entry);
        return {
          dispose: async () => {
            entry.disposed = true;
          },
        };
      },
    });

    try {
      const started = await harness.experimental_call("watchHostThread", {
        threadId: "thr_watch_1",
        providerKind: "agy",
        providerThreadId: parentId,
        ttlMs: 30_000,
      });
      expect(started.watching).toBe(true);
      expect(activeWatches.length).toBeGreaterThan(0);

      // Simulate native file change event
      await activeWatches[0]!.listener({
        kind: "changes",
        changes: [{ path: "transcript.jsonl", type: "update" }],
      });

      const signals = harness.experimental_getSignals();
      expect(
        signals.some(
          (s) => s.signal === "changed" && s.payload.threadId === "thr_watch_1",
        ),
      ).toBe(true);

      const removed = await harness.experimental_call("unwatchHostThread", {
        threadId: "thr_watch_1",
      });
      expect(removed.removed).toBe(true);
      expect(activeWatches.every((w) => w.disposed)).toBe(true);
    } finally {
      await harness.experimental_dispose();
    }
  });

  it("ignores watch-error events, reuses unchanged watches on renewal, and disposes subscriptions superseded mid-await (Critical #3)", async () => {
    const appData = makeBrainRoot();
    process.env["AGY_APP_DATA_DIR"] = appData;
    const parentId = "3c184c7f-cb43-4025-a9f7-a466b7febe12";
    const parentLogs = join(appData, "brain", parentId, ".system_generated", "logs");
    mkdirSync(parentLogs, { recursive: true });
    writeFileSync(join(parentLogs, "transcript.jsonl"), "", "utf8");

    const activeWatches: Array<{
      disposed: boolean;
      listener: (event: unknown) => Promise<void> | void;
    }> = [];
    let releaseStalledWatch: () => void = () => {};
    let stallNextWatch = false;
    let watchCreateCount = 0;

    const harness = experimental_createHostEntryHarness(hostEntry, {
      experimental_watch: async (_options, listener) => {
        watchCreateCount += 1;
        const entry = {
          disposed: false,
          listener: listener as (event: unknown) => Promise<void> | void,
        };
        activeWatches.push(entry);
        if (stallNextWatch) {
          stallNextWatch = false;
          await new Promise<void>((res) => {
            releaseStalledWatch = res;
          });
        }
        return {
          dispose: async () => {
            entry.disposed = true;
          },
        };
      },
    });

    try {
      await harness.experimental_call("watchHostThread", {
        threadId: "thr_reuse",
        providerKind: "agy",
        providerThreadId: parentId,
      });
      const countAfterFirst = watchCreateCount;
      // Renewing unchanged dirs must NOT recreate watchers
      await harness.experimental_call("watchHostThread", {
        threadId: "thr_reuse",
        providerKind: "agy",
        providerThreadId: parentId,
      });
      expect(watchCreateCount).toBe(countAfterFirst);

      // watch-error must NOT emit changed signal
      await activeWatches[0]!.listener({ kind: "watch-error", message: "transient" });
      expect(harness.experimental_getSignals()).toHaveLength(0);

      // Start a second thread watch whose experimental_watch stalls, then unwatch mid-flight
      stallNextWatch = true;
      const pendingWatch = harness.experimental_call("watchHostThread", {
        threadId: "thr_race",
        providerKind: "agy",
        providerThreadId: parentId,
      });
      await new Promise((r) => setTimeout(r, 20));
      await harness.experimental_call("unwatchHostThread", {
        threadId: "thr_race",
      });
      releaseStalledWatch();
      const res = await pendingWatch;
      expect(res.watching).toBe(false);
      expect(activeWatches[activeWatches.length - 1]!.disposed).toBe(true);
    } finally {
      await harness.experimental_dispose();
    }
  });

  it("dispatches zcode list/detail and filters cross-thread noise when watching parent agents dir", async () => {
    const zcodeHome = makeBrainRoot();
    process.env["ZCODE_HOME"] = zcodeHome;
    const agentsRoot = join(zcodeHome, "cli", "agents");
    mkdirSync(agentsRoot, { recursive: true });

    const activeWatches: Array<{
      rootPath: string;
      listener: (event: unknown) => Promise<void> | void;
    }> = [];

    const harness = experimental_createHostEntryHarness(hostEntry, {
      experimental_watch: async (options, listener) => {
        activeWatches.push({
          rootPath: options.rootPath,
          listener: listener as (event: unknown) => Promise<void> | void,
        });
        return { dispose: async () => {} };
      },
    });

    try {
      // Before thread dir exists, watchHostThread watches agentsRoot and ignores other threads
      const started = await harness.experimental_call("watchHostThread", {
        threadId: "thr_z_watch",
        providerKind: "zcode",
        providerThreadId: "bb-native-z-target",
      });
      expect(started.watching).toBe(true);
      expect(activeWatches[0]!.rootPath).toBe(agentsRoot);

      // Change in another thread must NOT emit a signal
      await activeWatches[0]!.listener({
        kind: "changes",
        changes: [{ path: join(agentsRoot, "bb-native-other", "agent_1", "metadata.json"), type: "update" }],
      });
      expect(harness.experimental_getSignals()).toHaveLength(0);

      // Change in target thread MUST emit a signal
      await activeWatches[0]!.listener({
        kind: "changes",
        changes: [{ path: join(agentsRoot, "bb-native-z-target", "agent_1", "metadata.json"), type: "create" }],
      });
      expect(harness.experimental_getSignals()).toHaveLength(1);

      // Now create the agent dir and verify listHostSubagents + getHostSubagentDetail
      const agentDir = join(agentsRoot, "bb-native-z-target", "agent_1");
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(
        join(agentDir, "metadata.json"),
        JSON.stringify({
          agentId: "agent_1",
          description: "ZCode Host Worker",
          status: "completed",
        }),
        "utf8",
      );
      writeFileSync(join(agentDir, "task.output"), "Task fallback output", "utf8");

      const list = await harness.experimental_call("listHostSubagents", {
        providerKind: "zcode",
        providerThreadId: "bb-native-z-target",
      });
      expect(list.summaries).toHaveLength(1);
      expect(list.summaries[0]!.id).toBe("agent_1");

      const detail = await harness.experimental_call("getHostSubagentDetail", {
        providerKind: "zcode",
        providerThreadId: "bb-native-z-target",
        subagentId: "agent_1",
      });
      expect(detail.detail).not.toBeNull();
      expect(detail.detail!.finalOutput).toBe("Task fallback output");
    } finally {
      await harness.experimental_dispose();
    }
  });
});
