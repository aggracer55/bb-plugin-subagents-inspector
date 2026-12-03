// @vitest-environment jsdom
import type React from "react";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  SubagentDetailResult,
  SubagentsListResult,
} from "../src/types.js";
import { makePromptFilename } from "../src/components/TaskPromptViewer.js";

afterEach(() => {
  cleanup();
});

function sampleListResult(): SubagentsListResult {
  return {
    threadId: "thr_1",
    providerId: "agy",
    truncated: false,
    hostWarning: null,
    subagents: [
      {
        id: "wf-1",
        parentId: null,
        source: "agy",
        kind: "workflow",
        title: "Analyze project modules",
        subagentType: "workflow",
        model: null,
        status: "running",
        startedAt: "2026-12-02T10:00:00.000Z",
        finishedAt: null,
        durationMs: null,
        stepCount: 4,
        toolCallCount: 0,
        childCount: 2,
        runningChildCount: 1,
        latestActivity: "Wave 2/6 running",
        tokens: null,
      },
      {
        id: "sub-1",
        parentId: null,
        source: "agy",
        kind: "subagent",
        title: "Code Reviewer",
        subagentType: "research",
        model: "gemini-4-hydrogen-tiered-xhigh",
        status: "completed",
        startedAt: "2026-12-02T09:50:00.000Z",
        finishedAt: "2026-12-02T09:51:12.000Z",
        durationMs: 72_000,
        stepCount: 6,
        toolCallCount: 4,
        childCount: 0,
        runningChildCount: 0,
        latestActivity: "Completed",
        tokens: { input: 12000, output: 1400, cacheRead: 4000 },
      },
    ],
  };
}

function sampleWorkflowDetail(): SubagentDetailResult {
  const wf = sampleListResult().subagents[0]!;
  return {
    threadId: "thr_1",
    hostWarning: null,
    detail: {
      summary: wf,
      prompt: "Workflow script: /tmp/analyze.py",
      finalOutput: null,
      truncated: false,
      steps: [
        {
          index: 1,
          turnIndex: 1,
          timestamp: "2026-12-02T10:00:05.000Z",
          status: "completed",
          model: null,
          thinking: null,
          text: "[phase] Static Module Analysis",
          toolCalls: [],
        },
      ],
      children: [
        {
          id: "worker-1",
          parentId: "wf-1",
          source: "agy",
          kind: "subagent",
          title: "Analyze batch 001",
          subagentType: "research",
          model: "gemini-4-hydrogen-tiered-high",
          status: "completed",
          startedAt: "2026-12-02T10:00:02.000Z",
          finishedAt: "2026-12-02T10:00:30.000Z",
          durationMs: 28_000,
          stepCount: 2,
          toolCallCount: 1,
          childCount: 0,
          runningChildCount: 0,
          latestActivity: "Completed",
          tokens: { input: 3000, output: 400, cacheRead: 0 },
        },
      ],
    },
  };
}

function sampleWorkerDetail(): SubagentDetailResult {
  const worker = sampleWorkflowDetail().detail!.children[0]!;
  return {
    threadId: "thr_1",
    hostWarning: null,
    detail: {
      summary: worker,
      prompt: "Analyze 120 project modules",
      finalOutput: "All 120 modules analyzed cleanly.",
      truncated: false,
      children: [],
      steps: [
        {
          index: 1,
          turnIndex: 1,
          timestamp: "2026-12-02T10:00:04.000Z",
          status: "completed",
          model: "gemini-4-hydrogen-tiered-high",
          thinking: "Checking module dependencies and export boundaries carefully.",
          text: null,
          toolCalls: [
            {
              id: "tc-w1",
              name: "read_file",
              summary: "batch_001.json",
              status: "completed",
              durationMs: 40,
              outputPreview: "[{\"id\":1}]",
            },
          ],
        },
      ],
    },
  };
}

describe("app.tsx frontend slots", () => {
  it("registers Info section, Context Card section, and Subagents fixed thread tab", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    expect(app.threadInfoSections.some((s) => s.id === "subagents")).toBe(true);
    expect(app.threadContextCardSections.some((s) => s.id === "subagents")).toBe(true);
    const tab = app.tabs.find((t) => t.id === "subagents");
    expect(tab).toBeDefined();
    expect(tab!.availability).toBe("fixed");
    expect(tab!.context).toEqual({ kind: "thread" });
  });

  it("hides Info section when thread has 0 subagents and opens tab with target on click", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    const infoSlot = app.threadInfoSections.find((s) => s.id === "subagents")!;

    const empty = renderSlot(
      infoSlot,
      { threadId: "thr_empty", projectId: "proj_1", environment: null },
      {
        rpc: {
          listSubagents: () => ({
            threadId: "thr_empty",
            providerId: "agy",
            subagents: [],
            truncated: false,
            hostWarning: null,
          }),
        },
      },
    );
    await waitFor(() => {
      expect(empty.inspection.rpcCalls.some((c) => c.method === "listSubagents")).toBe(true);
    });
    expect(empty.container.textContent).toBe("");
    empty.lifecycle.unmount();

    const openTab = vi.fn(() => true);
    const filled = renderSlot(
      infoSlot,
      { threadId: "thr_1", projectId: "proj_1", environment: { id: "env_1" } },
      {
        rpc: {
          listSubagents: () => sampleListResult(),
        },
        experimental_panel: { openTab },
      },
    );

    const reviewerRow = await filled.findByText("Code Reviewer");
    fireEvent.click(reviewerRow);
    expect(openTab).toHaveBeenCalledWith(
      expect.objectContaining({
        tab: { id: "subagents", context: { kind: "thread" }, availability: "fixed" },
        target: { subagentId: "sub-1" },
      }),
    );
    filled.lifecycle.unmount();
  });

  it("respects showInThreadContextCard setting in Context Card section", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    const cardSlot = app.threadContextCardSections.find((s) => s.id === "subagents")!;

    const hidden = renderSlot(
      cardSlot,
      { threadId: "thr_1", projectId: "proj_1", environment: null },
      {
        settings: { showInThreadContextCard: false },
        rpc: { listSubagents: () => sampleListResult() },
      },
    );
    expect(hidden.container.textContent).toBe("");
    hidden.lifecycle.unmount();

    const shown = renderSlot(
      cardSlot,
      { threadId: "thr_1", projectId: "proj_1", environment: null },
      {
        settings: { showInThreadContextCard: true },
        rpc: { listSubagents: () => sampleListResult() },
      },
    );
    expect(await shown.findByText(/Analyze project modules/)).toBeTruthy();
    shown.lifecycle.unmount();
  });

  it("renders Subagents tab with switcher, thinking, tool calls, drill-down into workers, and Back breadcrumb", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    const tabSlot = app.tabs.find(
      (t) =>
        t.id === "subagents" &&
        t.availability === "fixed" &&
        t.context.kind === "thread",
    );
    expect(tabSlot).toBeDefined();
    if (
      !tabSlot ||
      tabSlot.availability !== "fixed" ||
      tabSlot.context.kind !== "thread"
    ) {
      throw new Error("Expected fixed thread tab");
    }

    const slot = renderSlot(
      { component: tabSlot.component as React.ComponentType<{ threadId: string; environment: { id: string } | null }> },
      { threadId: "thr_1", environment: { id: "env_1" } },
      {
        settings: { autoExpandThinking: "all" },
        rpc: {
          listSubagents: () => sampleListResult(),
          getSubagentDetail: (input: unknown) => {
            const { subagentId } = input as { subagentId: string };
            if (subagentId === "worker-1") return sampleWorkerDetail();
            return sampleWorkflowDetail();
          },
          setThreadWatch: () => ({ ok: true }),
        },
      },
    );

    // Defaults to newest running item (workflow) and shows its worker list
    expect(await slot.findByText("Analyze batch 001")).toBeTruthy();

    // Drill down into worker
    fireEvent.click(slot.getByText("Analyze batch 001"));
    expect(
      await slot.findByText("Checking module dependencies and export boundaries carefully."),
    ).toBeTruthy();
    expect(slot.getByText("read_file")).toBeTruthy();
    expect(slot.getByText("All 120 modules analyzed cleanly.")).toBeTruthy();

    // Back breadcrumb returns to parent workflow
    const backBtn = slot.getByRole("button", { name: /Back to Analyze project modules/i });
    fireEvent.click(backBtn);
    expect(await slot.findByText("[phase] Static Module Analysis")).toBeTruthy();

    slot.lifecycle.unmount();
  });

  it("clears stale Thread A data on thread switch and formats unknown status & partial tokens cleanly (Important #4 & Minor #8)", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    const infoSlot = app.threadInfoSections.find((s) => s.id === "subagents")!;

    // 1. Unknown status renders aria-label="Unknown" (not "Completed")
    const unknownSlot = renderSlot(
      infoSlot,
      { threadId: "thr_unknown", projectId: "proj_1", environment: null },
      {
        rpc: {
          listSubagents: () => ({
            threadId: "thr_unknown",
            providerId: "agy",
            truncated: false,
            hostWarning: null,
            subagents: [
              {
                ...sampleListResult().subagents[1]!,
                id: "sub-unk",
                status: "unknown",
              },
            ],
          }),
        },
      },
    );
    expect(await unknownSlot.findByLabelText("Unknown")).toBeTruthy();
    unknownSlot.lifecycle.unmount();

    // 2. Switching threadId in SubagentsPanelTab from Thread A to failing Thread B must NOT keep Thread A's items
    const tabSlot = app.tabs.find(
      (t) =>
        t.id === "subagents" &&
        t.availability === "fixed" &&
        t.context.kind === "thread",
    )!;
    const TabComponent = tabSlot.component as React.ComponentType<{
      threadId: string;
      environment: { id: string } | null;
    }>;
    const slot = renderSlot(
      { component: TabComponent },
      { threadId: "thr_A", environment: { id: "env_1" } },
      {
        rpc: {
          listSubagents: (input: unknown) => {
            const { threadId } = input as { threadId: string };
            if (threadId === "thr_A") return sampleListResult();
            throw new Error("Thread B unreachable");
          },
          getSubagentDetail: () => sampleWorkflowDetail(),
          setThreadWatch: () => ({ ok: true }),
        },
      },
    );

    expect(await slot.findByText("Analyze batch 001")).toBeTruthy();

    // Re-render mounted tab with Thread B
    slot.rerender(
      <TabComponent
        threadId="thr_B"
        environment={{ id: "env_2" }}
      />,
    );

    expect(await slot.findByText(/Thread B unreachable/)).toBeTruthy();
    expect(slot.queryByText("Analyze batch 001")).toBeNull();
    slot.lifecycle.unmount();
  });

  it("opens Task prompt in a dedicated side-panel action tab with Preview/Raw toggle and sanitized .md filename", async () => {
    expect(makePromptFilename("Final Branch Code Reviewer")).toBe(
      "final-branch-code-reviewer-prompt.md",
    );
    expect(makePromptFilename("   ")).toBe("task-prompt.md");

    const app = await loadPluginApp(() => import("../app.js"));
    const tabSlot = app.tabs.find(
      (t) =>
        t.id === "subagents" &&
        t.availability === "fixed" &&
        t.context.kind === "thread",
    )!;
    const promptTabSlot = app.tabs.find(
      (t) =>
        t.id === "task-prompt" &&
        t.availability === "action" &&
        t.context.kind === "thread",
    );
    expect(promptTabSlot).toBeDefined();

    const openTab = vi.fn(() => true);
    const slot = renderSlot(
      {
        component: tabSlot.component as React.ComponentType<{
          threadId: string;
          environment: { id: string } | null;
        }>,
      },
      { threadId: "thr_md", environment: { id: "env_1" } },
      {
        experimental_panel: { openTab },
        rpc: {
          listSubagents: () => sampleListResult(),
          getSubagentDetail: () => sampleWorkflowDetail(),
          setThreadWatch: () => ({ ok: true }),
        },
      },
    );

    const openTabBtn = await slot.findByRole("button", {
      name: /Open Task prompt in new tab/i,
    });
    fireEvent.click(openTabBtn);

    expect(openTab).toHaveBeenCalledWith({
      tab: {
        id: "task-prompt",
        context: { kind: "thread" },
        availability: "action",
      },
      params: {
        subagentId: "wf-1",
        title: "Analyze project modules",
      },
      title: "analyze-project-modules-prompt.md",
    });
    slot.lifecycle.unmount();

    // Render the dedicated action tab itself and verify filename, content, and Preview/Raw switch
    const promptSlot = renderSlot(
      {
        component: promptTabSlot!.component as React.ComponentType<{
          threadId: string;
          environment: { id: string } | null;
          params: Record<string, string> | null;
        }>,
      },
      {
        threadId: "thr_md",
        environment: { id: "env_1" },
        params: { subagentId: "wf-1", title: "Analyze project modules" },
      },
      {
        experimental_panel: { openTab },
        rpc: {
          listSubagents: () => sampleListResult(),
          getSubagentDetail: () => sampleWorkflowDetail(),
        },
      },
    );

    expect(
      await promptSlot.findByText("analyze-project-modules-prompt.md"),
    ).toBeTruthy();
    expect(
      promptSlot.getByText(/Workflow script: \/tmp\/analyze\.py/),
    ).toBeTruthy();

    const rawBtn = promptSlot.getByRole("button", { name: /^Raw$/i });
    fireEvent.click(rawBtn);
    expect(rawBtn.getAttribute("aria-pressed")).toBe("true");

    promptSlot.lifecycle.unmount();
  });
});
