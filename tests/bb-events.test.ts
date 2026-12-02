import { describe, expect, it } from "vitest";
import {
  extractProviderThreadId,
  reduceBbEventsToSubagents,
  type RawBbThreadEvent,
} from "../src/adapters/bb-events.js";

function ev(
  sequence: number,
  type: string,
  data: Record<string, unknown>,
  extra: Partial<RawBbThreadEvent> = {},
): RawBbThreadEvent {
  return {
    sequence,
    type,
    itemId: (data.item as { id?: string } | undefined)?.id ?? (data.itemId as string | undefined) ?? null,
    itemKind: (data.item as { type?: string } | undefined)?.type ?? null,
    parentToolCallId:
      (data.parentToolCallId as string | undefined) ??
      ((data.item as { parentToolCallId?: string } | undefined)?.parentToolCallId ?? null),
    providerThreadId: (data.providerThreadId as string | undefined) ?? "prov-1",
    createdAt: 1796000000000 + sequence * 1000,
    data,
    ...extra,
  };
}

describe("bb-events adapter", () => {
  it("extracts providerThreadId from thread/identity first and falls back to any event", () => {
    expect(
      extractProviderThreadId([
        ev(1, "item/started", { providerThreadId: "fallback-id" }),
        ev(2, "thread/identity", { providerThreadId: "identity-id" }),
      ]),
    ).toBe("identity-id");

    expect(
      extractProviderThreadId([
        ev(1, "item/started", { providerThreadId: "only-fallback" }),
      ]),
    ).toBe("only-fallback");

    expect(extractProviderThreadId([])).toBeNull();
  });

  it("reduces Claude Code delegation + child webFetch + merged child backgroundTask without duplicating", () => {
    const events: RawBbThreadEvent[] = [
      ev(1, "item/started", {
        providerThreadId: "cc-1",
        item: {
          type: "delegation",
          id: "del-1",
          childRef: "toolu_01ABC",
          label: "Fetch Claude Code auth docs",
          status: "pending",
          background: false,
          presentation: { detail: "web-fetch" },
        },
      }),
      ev(
        2,
        "item/started",
        {
          providerThreadId: "cc-1",
          item: {
            type: "backgroundTask",
            id: "bg-1",
            taskType: "local_agent",
            description: "Fetch Claude Code auth docs",
            status: "pending",
            taskStatus: "running",
          },
        },
        { parentToolCallId: "del-1" },
      ),
      ev(
        3,
        "item/started",
        {
          providerThreadId: "cc-1",
          item: {
            type: "webFetch",
            id: "wf-1",
            url: "https://code.claude.com/docs/en/authentication",
            prompt: "Check auth docs",
            status: "pending",
          },
        },
        { parentToolCallId: "del-1" },
      ),
      ev(
        4,
        "item/completed",
        {
          providerThreadId: "cc-1",
          item: {
            type: "webFetch",
            id: "wf-1",
            url: "https://code.claude.com/docs/en/authentication",
            status: "completed",
            result: "OAuth lasts 30 days",
          },
        },
        { parentToolCallId: "del-1" },
      ),
      ev(
        5,
        "item/backgroundTask/completed",
        {
          providerThreadId: "cc-1",
          item: {
            type: "backgroundTask",
            id: "bg-1",
            taskType: "local_agent",
            status: "completed",
            taskStatus: "completed",
            usage: { totalTokens: 50961, toolUses: 4, durationMs: 23715 },
            summary: "Auth tokens refresh automatically.",
          },
        },
        { parentToolCallId: "del-1" },
      ),
      ev(6, "item/completed", {
        providerThreadId: "cc-1",
        item: {
          type: "delegation",
          id: "del-1",
          childRef: "toolu_01ABC",
          label: "Fetch Claude Code auth docs",
          status: "completed",
          background: false,
          summary: "Auth tokens refresh automatically.",
        },
      }),
    ];

    const res = reduceBbEventsToSubagents(events);
    expect(res.summaries).toHaveLength(1);
    const summary = res.summaries[0]!;
    expect(summary.id).toBe("toolu_01ABC");
    expect(summary.title).toBe("Fetch Claude Code auth docs");
    expect(summary.subagentType).toBe("web-fetch");
    expect(summary.status).toBe("completed");
    expect(summary.durationMs).toBe(23715);
    expect(summary.tokens?.input).toBe(50961);
    expect(summary.toolCallCount).toBe(1);

    const detail = res.details.get(summary.id);
    expect(detail).toBeDefined();
    expect(detail!.finalOutput).toContain("Auth tokens refresh automatically.");
    expect(detail!.steps.flatMap((s) => s.toolCalls)).toHaveLength(1);
    expect(detail!.steps.flatMap((s) => s.toolCalls)[0]!.name).toBe("webFetch");
  });

  it("excludes local_bash background tasks while allowing top-level agent/workflow background tasks", () => {
    const events: RawBbThreadEvent[] = [
      ev(1, "item/started", {
        item: {
          type: "backgroundTask",
          id: "bash-1",
          taskType: "local_bash",
          description: "npm test",
          status: "pending",
          taskStatus: "running",
        },
      }),
      ev(2, "item/started", {
        item: {
          type: "backgroundTask",
          id: "wf-task-1",
          taskType: "workflow",
          description: "Parallel Audit Workflow",
          status: "pending",
          taskStatus: "running",
        },
      }),
    ];

    const res = reduceBbEventsToSubagents(events);
    expect(res.summaries).toHaveLength(1);
    expect(res.summaries[0]!.id).toBe("wf-task-1");
    expect(res.summaries[0]!.kind).toBe("workflow");
    expect(res.summaries[0]!.status).toBe("running");
  });

  it("groups multi-turn Codex delegations sharing persistent childRef into one logical agent with turnIndex", () => {
    const events: RawBbThreadEvent[] = [
      ev(1, "item/started", {
        item: {
          type: "delegation",
          id: "inv-1",
          childRef: "codex-thread-abc",
          label: "/workspace/reviewer",
          status: "pending",
        },
      }),
      ev(
        2,
        "item/completed",
        {
          item: {
            type: "reasoning",
            id: "r-1",
            summary: ["Inspecting src/renderer.ts"],
            content: [],
          },
        },
        { parentToolCallId: "inv-1" },
      ),
      ev(
        3,
        "item/agentMessage/delta",
        { itemId: "m-1", delta: "Found 2 issues." },
        { parentToolCallId: "inv-1" },
      ),
      ev(4, "item/completed", {
        item: {
          type: "delegation",
          id: "inv-1",
          childRef: "codex-thread-abc",
          label: "/workspace/reviewer",
          status: "completed",
        },
      }),
      ev(10, "item/started", {
        item: {
          type: "delegation",
          id: "inv-2",
          childRef: "codex-thread-abc",
          label: "/workspace/reviewer",
          status: "pending",
        },
      }),
      ev(
        11,
        "item/completed",
        {
          item: {
            type: "commandExecution",
            id: "cmd-2",
            command: "sed -n '1,20p' src/engine.ts",
            status: "completed",
            aggregatedOutput: "export function render() {}",
          },
        },
        { parentToolCallId: "inv-2" },
      ),
      ev(
        12,
        "item/agentMessage/delta",
        { itemId: "m-2", delta: "Second check clean." },
        { parentToolCallId: "inv-2" },
      ),
      ev(13, "item/completed", {
        item: {
          type: "delegation",
          id: "inv-2",
          childRef: "codex-thread-abc",
          label: "/workspace/reviewer",
          status: "completed",
        },
      }),
    ];

    const res = reduceBbEventsToSubagents(events);
    expect(res.summaries).toHaveLength(1);
    expect(res.summaries[0]!.id).toBe("codex-thread-abc");
    const detail = res.details.get("codex-thread-abc")!;
    expect(detail.steps.some((s) => s.turnIndex === 1)).toBe(true);
    expect(detail.steps.some((s) => s.turnIndex === 2)).toBe(true);
    expect(detail.steps.some((s) => s.thinking?.includes("Inspecting src/renderer.ts"))).toBe(true);
    expect(detail.finalOutput).toContain("Second check clean.");
  });

  it("attaches nested depth-2 delegations to parent children instead of top-level summaries", () => {
    const events: RawBbThreadEvent[] = [
      ev(1, "item/started", {
        item: {
          type: "delegation",
          id: "top-1",
          childRef: "ref-top",
          label: "Lead Reviewer",
          status: "pending",
        },
      }),
      ev(
        2,
        "item/started",
        {
          item: {
            type: "delegation",
            id: "nested-1",
            childRef: "ref-nested",
            label: "Security Helper",
            status: "pending",
          },
        },
        { parentToolCallId: "top-1" },
      ),
      ev(
        3,
        "item/completed",
        {
          item: {
            type: "delegation",
            id: "nested-1",
            childRef: "ref-nested",
            label: "Security Helper",
            status: "completed",
            summary: "No vulns",
          },
        },
        { parentToolCallId: "top-1" },
      ),
      ev(4, "item/completed", {
        item: {
          type: "delegation",
          id: "top-1",
          childRef: "ref-top",
          label: "Lead Reviewer",
          status: "completed",
        },
      }),
    ];

    const res = reduceBbEventsToSubagents(events);
    expect(res.summaries).toHaveLength(1);
    expect(res.summaries[0]!.id).toBe("ref-top");
    expect(res.summaries[0]!.childCount).toBe(1);
    expect(res.summaries[0]!.runningChildCount).toBe(0);

    const topDetail = res.details.get("ref-top")!;
    expect(topDetail.children).toHaveLength(1);
    expect(topDetail.children[0]!.id).toBe("ref-nested");
    expect(topDetail.children[0]!.parentId).toBe("ref-top");

    const nestedDetail = res.details.get("ref-nested")!;
    expect(nestedDetail.summary.parentId).toBe("ref-top");
    expect(nestedDetail.finalOutput).toBe("No vulns");
  });

  it("parses real SDK workflow.agents shape (index/state/resultPreview), maps interrupted/killed statuses, and avoids double-counting cumulative usage", () => {
    const events: RawBbThreadEvent[] = [
      ev(1, "item/started", {
        item: {
          type: "backgroundTask",
          id: "wf-sdk-1",
          taskType: "workflow",
          description: "SDK Workflow",
          status: "pending",
          taskStatus: "running",
          usage: { inputTokens: 1000, outputTokens: 200, durationMs: 5000 },
          workflow: {
            agents: [
              {
                index: 0,
                label: "Batch 0",
                model: "claude-sonnet",
                state: "done",
                agentType: "research",
                resultPreview: "Batch 0 OK",
                tokens: { input: 500, output: 100 },
                toolCalls: 3,
                durationMs: 2500,
              },
              {
                index: 1,
                label: "Batch 1",
                model: "claude-sonnet",
                state: "queued",
                agentType: "research",
              },
            ],
          },
        },
      }),
      ev(2, "item/backgroundTask/completed", {
        item: {
          type: "backgroundTask",
          id: "wf-sdk-1",
          taskType: "workflow",
          description: "SDK Workflow",
          status: "completed",
          taskStatus: "killed",
          usage: { inputTokens: 1500, outputTokens: 300, durationMs: 8000 },
        },
      }),
      ev(3, "item/started", {
        item: {
          type: "delegation",
          id: "del-ws",
          childRef: "ref-ws",
          label: "Search agent",
          status: "pending",
        },
      }),
      ev(
        4,
        "item/completed",
        {
          item: {
            type: "webSearch",
            id: "ws-1",
            queries: ["bb plugin sdk", "node sqlite"],
            status: "completed",
            resultText: "Found 5 docs",
          },
        },
        { parentToolCallId: "del-ws" },
      ),
      ev(
        5,
        "item/reasoning/summaryTextDelta",
        { itemId: "r-stream", delta: "Thinking stream..." },
        { parentToolCallId: "del-ws" },
      ),
      ev(
        6,
        "item/completed",
        {
          item: {
            type: "reasoning",
            id: "r-stream",
            summary: [],
            content: [],
          },
        },
        { parentToolCallId: "del-ws" },
      ),
      ev(7, "item/completed", {
        item: {
          type: "delegation",
          id: "del-ws",
          childRef: "ref-ws",
          label: "Search agent",
          status: "interrupted",
        },
      }),
    ];

    const res = reduceBbEventsToSubagents(events);
    const wf = res.summaries.find((s) => s.id === "wf-sdk-1")!;
    expect(wf.status).toBe("failed");
    expect(wf.durationMs).toBe(8000);
    expect(wf.tokens?.input).toBe(1500);
    expect(wf.childCount).toBe(2);
    expect(wf.runningChildCount).toBe(1);

    const wfDetail = res.details.get("wf-sdk-1")!;
    expect(wfDetail.children.map((c) => c.title).sort()).toEqual(["Batch 0", "Batch 1"]);
    const batch0 = res.details.get("wf-sdk-1:agent:0")!;
    expect(batch0.summary.status).toBe("completed");
    expect(batch0.summary.toolCallCount).toBe(3);
    expect(batch0.finalOutput).toBe("Batch 0 OK");

    const wsSummary = res.summaries.find((s) => s.id === "ref-ws")!;
    expect(wsSummary.status).toBe("failed");
    const wsDetail = res.details.get("ref-ws")!;
    const wsTool = wsDetail.steps.flatMap((s) => s.toolCalls)[0]!;
    expect(wsTool.summary).toContain("bb plugin sdk");
    expect(wsTool.outputPreview).toBe("Found 5 docs");
    const reasonStep = wsDetail.steps.find((s) => s.thinking === "Thinking stream...")!;
    expect(reasonStep.status).toBe("completed");
  });

  it("clears finishedAt when a multi-turn delegation resumes into running", () => {
    const events: RawBbThreadEvent[] = [
      ev(1, "item/started", {
        item: { type: "delegation", id: "t1", childRef: "persist-1", label: "Reviewer", status: "pending" },
      }),
      ev(2, "item/completed", {
        item: { type: "delegation", id: "t1", childRef: "persist-1", label: "Reviewer", status: "completed" },
      }),
      ev(10, "item/started", {
        item: { type: "delegation", id: "t2", childRef: "persist-1", label: "Reviewer", status: "pending" },
      }),
    ];
    const res = reduceBbEventsToSubagents(events);
    expect(res.summaries[0]!.status).toBe("running");
    expect(res.summaries[0]!.finishedAt).toBeNull();
  });
});
