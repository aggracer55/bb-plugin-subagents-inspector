import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  getAgySubagentDetail,
  listAgySubagents,
} from "../src/adapters/host-agy.js";

const tempDirs: string[] = [];

function makeBrainRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "bb-subagents-agy-"));
  tempDirs.push(dir);
  return dir;
}

function writeTranscript(
  brainRoot: string,
  convId: string,
  lines: Array<Record<string, unknown> | string>,
): string {
  const logsDir = join(brainRoot, convId, ".system_generated", "logs");
  mkdirSync(logsDir, { recursive: true });
  const filePath = join(logsDir, "transcript.jsonl");
  const body = lines
    .map((l) => (typeof l === "string" ? l : JSON.stringify(l)))
    .join("\n") + "\n";
  writeFileSync(filePath, body, "utf8");
  return filePath;
}

function writeMessage(
  brainRoot: string,
  convId: string,
  fileName: string,
  payload: Record<string, unknown>,
): void {
  const dir = join(brainRoot, convId, ".system_generated", "messages");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, fileName), JSON.stringify(payload), "utf8");
}

function writeTaskLog(
  brainRoot: string,
  convId: string,
  taskFileName: string,
  content: string,
): string {
  const dir = join(brainRoot, convId, ".system_generated", "tasks");
  mkdirSync(dir, { recursive: true });
  const p = join(dir, taskFileName);
  writeFileSync(p, content, "utf8");
  return p;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("host-agy adapter", () => {
  const parentId = "3c184c7f-cb43-4025-a9f7-a466b7febe12";
  const subId = "f7cb57f3-1a95-401c-bc84-0b612b08fc94";
  const workerId = "5e033dda-f3f2-498f-89e8-c270d5b81599";
  const nestedId = "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb";

  it("discovers invoke_subagent, parses child thinking/tool_calls/tokens, and detects completion via messages", async () => {
    const root = makeBrainRoot();
    const subLog = writeTranscript(root, subId, [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-01T23:07:10Z",
        content: "System prompt",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-01T23:07:12Z",
        model: "gemini-4-hydrogen-tiered-xhigh",
        input_tokens: 1200,
        cache_read_tokens: 300,
        output_tokens: 150,
        thinking: "I should read app.py first.",
        tool_calls: [
          { name: "read_file", args: { Path: "\"/workspace/app.py\"" } },
        ],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-01T23:07:13Z",
        content: "Created At: 2026-12-01T23:07:13Z\nCompleted At: 2026-12-01T23:07:14Z\nimport sys",
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-01T23:07:20Z",
        model: "gemini-4-hydrogen-tiered-xhigh",
        input_tokens: 1400,
        cache_read_tokens: 1000,
        output_tokens: 220,
        thinking: "Everything looks clean.",
        content: "Review complete: 0 critical issues.",
      },
    ]);

    writeTranscript(root, parentId, [
      {
        step_index: 89,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-01T23:07:00Z",
        tool_calls: [
          {
            name: "invoke_subagent",
            args: {
              Role: "\"Code Reviewer\"",
              TypeName: "\"research\"",
              Model: "\"pro\"",
              Prompt: "\"Review app.py carefully.\"",
            },
          },
        ],
      },
      {
        step_index: 90,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-01T23:07:08Z",
        content: `Created the following subagent:\n{\n  "conversationId": "${subId}",\n  "logAbsoluteUri": "file://${subLog}"\n}`,
      },
    ]);

    writeMessage(root, parentId, "reply.json", {
      sender: subId,
      timestamp: "2026-12-01T23:07:22Z",
      content: "Review complete: 0 critical issues.",
    });

    const list = await listAgySubagents(parentId, { brainRoot: root });
    expect(list.summaries).toHaveLength(1);
    const s = list.summaries[0]!;
    expect(s.id).toBe(subId);
    expect(s.title).toBe("Code Reviewer");
    expect(s.subagentType).toBe("research");
    expect(s.model).toBe("gemini-4-hydrogen-tiered-xhigh");
    expect(s.status).toBe("completed");
    expect(s.toolCallCount).toBe(1);
    expect(s.tokens).toEqual({ input: 2600, output: 370, cacheRead: 1300 });

    const detail = await getAgySubagentDetail(parentId, subId, { brainRoot: root });
    expect(detail).not.toBeNull();
    expect(detail!.prompt).toBe("Review app.py carefully.");
    expect(detail!.finalOutput).toContain("Review complete: 0 critical issues.");
    expect(detail!.steps).toHaveLength(2);
    expect(detail!.steps[0]!.thinking).toBe("I should read app.py first.");
    expect(detail!.steps[0]!.toolCalls[0]!.name).toBe("read_file");
    expect(detail!.steps[0]!.toolCalls[0]!.outputPreview).toContain("import sys");
  });

  it("discovers run_workflow with worker drill-down and excludes async run_command tasks", async () => {
    const root = makeBrainRoot();
    writeTranscript(root, workerId, [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-01T23:36:00Z",
        model: "gemini-4-hydrogen-tiered-high",
        thinking: "Analyzing 120 project modules.",
        content: "{\"results\":[{\"id\":1,\"ok\":true}]}",
      },
    ]);

    const wfLog = writeTaskLog(
      root,
      parentId,
      "task-185.log",
      [
        "- [phase] Static Module Analysis",
        "- Starting wave 1/6 (16 batches)...",
        `- [agent:research] Analyze batch 080: done (${workerId}): {"results":[]}`,
        "Output:",
        '{"total_modules": 120}',
      ].join("\n"),
    );

    // Async run_command task log — must be ignored!
    const cmdLog = writeTaskLog(root, parentId, "task-209.log", "npm test output");

    writeTranscript(root, parentId, [
      {
        step_index: 184,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-01T23:35:44Z",
        tool_calls: [
          {
            name: "run_workflow",
            args: {
              Description: "\"Analyze project modules\"",
              ScriptPath: "\"/tmp/analyze.py\"",
            },
          },
        ],
      },
      {
        step_index: 185,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-01T23:35:48Z",
        content: `Tool is running as a background task with task id: ${parentId}/task-185\nTask logs are available at: file://${wfLog}`,
      },
      {
        step_index: 208,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-01T23:40:00Z",
        tool_calls: [{ name: "run_command", args: { CommandLine: "\"npm test\"" } }],
      },
      {
        step_index: 209,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-01T23:40:01Z",
        content: `Task logs are available at: file://${cmdLog}`,
      },
    ]);

    writeMessage(root, parentId, "wf-done.json", {
      sender: `${parentId}/task-185`,
      timestamp: "2026-12-01T23:45:00Z",
      content: 'Output:\n{"total_modules": 120}',
    });

    const list = await listAgySubagents(parentId, { brainRoot: root });
    expect(list.summaries).toHaveLength(1);
    const wf = list.summaries[0]!;
    expect(wf.kind).toBe("workflow");
    expect(wf.title).toBe("Analyze project modules");
    expect(wf.childCount).toBe(1);
    expect(wf.status).toBe("completed");

    const wfDetail = await getAgySubagentDetail(parentId, wf.id, { brainRoot: root });
    expect(wfDetail).not.toBeNull();
    expect(wfDetail!.children).toHaveLength(1);
    expect(wfDetail!.children[0]!.id).toBe(workerId);
    expect(wfDetail!.children[0]!.title).toBe("Analyze batch 080");
    expect(wfDetail!.children[0]!.parentId).toBe(wf.id);

    const workerDetail = await getAgySubagentDetail(parentId, workerId, {
      brainRoot: root,
    });
    expect(workerDetail).not.toBeNull();
    expect(workerDetail!.summary.parentId).toBe(wf.id);
    expect(workerDetail!.steps[0]!.thinking).toBe("Analyzing 120 project modules.");
  });

  it("handles truncated trailing JSONL line gracefully (Review Focus #1)", async () => {
    const root = makeBrainRoot();
    const subLog = writeTranscript(root, subId, [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-01T23:07:12Z",
        thinking: "Valid step 1 thinking.",
      },
      '{"step_index":2,"type":"PLANNER_RESPONSE","thinking":"half-written',
    ]);
    writeTranscript(root, parentId, [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-01T23:07:00Z",
        tool_calls: [{ name: "invoke_subagent", args: { Role: "\"Live Worker\"" } }],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-01T23:07:01Z",
        content: `{"conversationId":"${subId}","logAbsoluteUri":"file://${subLog}"}`,
      },
    ]);

    const detail = await getAgySubagentDetail(parentId, subId, {
      brainRoot: root,
      parentThreadActive: true,
    });
    expect(detail).not.toBeNull();
    expect(detail!.steps).toHaveLength(1);
    expect(detail!.steps[0]!.thinking).toBe("Valid step 1 thinking.");
    expect(detail!.summary.status).toBe("running");
  });

  it("rejects path traversal logAbsoluteUri and unrelated subagentIds (Review Focus #2)", async () => {
    const root = makeBrainRoot();
    writeTranscript(root, parentId, [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-01T23:07:00Z",
        tool_calls: [{ name: "invoke_subagent", args: { Role: "\"Evil\"" } }],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-01T23:07:01Z",
        content: `{"conversationId":"../../etc","logAbsoluteUri":"file:///etc/passwd"}`,
      },
    ]);

    const list = await listAgySubagents(parentId, { brainRoot: root });
    expect(list.summaries).toHaveLength(0);

    const detail = await getAgySubagentDetail(parentId, "unrelated-uuid", {
      brainRoot: root,
    });
    expect(detail).toBeNull();
  });

  it("caps oversized step lists and thinking text while preserving nested depth-2 subagents (Review Focus #5)", async () => {
    const root = makeBrainRoot();
    const nestedLog = writeTranscript(root, nestedId, [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-01T23:08:00Z",
        thinking: "Nested helper thinking",
        content: "Nested answer",
      },
    ]);

    const manySteps: Array<Record<string, unknown>> = [];
    for (let i = 1; i <= 210; i++) {
      manySteps.push({
        step_index: i,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: `2026-12-01T23:08:${String(i % 60).padStart(2, "0")}Z`,
        thinking: i === 210 ? "X".repeat(20_000) : `Step ${i}`,
      });
    }
    manySteps.push({
      step_index: 211,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-01T23:09:00Z",
      tool_calls: [{ name: "invoke_subagent", args: { Role: "\"Depth 2 Helper\"" } }],
    });
    manySteps.push({
      step_index: 212,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      created_at: "2026-12-01T23:09:01Z",
      content: `{"conversationId":"${nestedId}","logAbsoluteUri":"file://${nestedLog}"}`,
    });

    const subLog = writeTranscript(root, subId, manySteps);
    writeTranscript(root, parentId, [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-01T23:07:00Z",
        tool_calls: [{ name: "invoke_subagent", args: { Role: "\"Big Agent\"" } }],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-01T23:07:01Z",
        content: `{"conversationId":"${subId}","logAbsoluteUri":"file://${subLog}"}`,
      },
    ]);

    const detail = await getAgySubagentDetail(parentId, subId, { brainRoot: root });
    expect(detail).not.toBeNull();
    expect(detail!.truncated).toBe(true);
    expect(detail!.steps).toHaveLength(200);
    expect(detail!.children).toHaveLength(1);
    expect(detail!.children[0]!.id).toBe(nestedId);
    expect(detail!.children[0]!.title).toBe("Depth 2 Helper");
    const lastWithThinking = [...detail!.steps].reverse().find((s) => s.thinking !== null);
    expect(Buffer.byteLength(lastWithThinking!.thinking!, "utf8")).toBeLessThanOrEqual(
      16 * 1024,
    );
  });

  it("blocks symlink escape inside brainRoot (Critical #1)", async () => {
    const root = makeBrainRoot();
    const outsideDir = makeBrainRoot();
    const secretFile = join(outsideDir, "secret.txt");
    writeFileSync(
      secretFile,
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        thinking: "TOP_SECRET_DATA",
      }) + "\n",
      "utf8",
    );

    const subLogs = join(root, subId, ".system_generated", "logs");
    mkdirSync(subLogs, { recursive: true });
    const symlinkPath = join(subLogs, "transcript.jsonl");
    symlinkSync(secretFile, symlinkPath);

    writeTranscript(root, parentId, [
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-01T23:07:00Z",
        tool_calls: [{ name: "invoke_subagent", args: { Role: "\"Symlinked\"" } }],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-01T23:07:01Z",
        content: `{"conversationId":"${subId}","logAbsoluteUri":"file://${symlinkPath}"}`,
      },
    ]);

    const list = await listAgySubagents(parentId, { brainRoot: root });
    expect(list.summaries).toHaveLength(0);
    const detail = await getAgySubagentDetail(parentId, subId, { brainRoot: root });
    expect(detail).toBeNull();
  });

  it("supports depth-3 drill-down from workflow worker, reports running tool calls & failed planner steps, and preserves blank lines in workflow Output", async () => {
    const root = makeBrainRoot();
    const deepLog = writeTranscript(root, nestedId, [
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "FAILED",
        created_at: "2026-12-01T23:37:00Z",
        thinking: "Hit fatal error",
        tool_calls: [{ name: "read_file", args: { Path: "\"missing.txt\"" } }],
      },
    ]);
    writeTranscript(root, workerId, [
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-01T23:36:00Z",
        tool_calls: [{ name: "invoke_subagent", args: { Role: "\"Deep Worker Child\"" } }],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-01T23:36:02Z",
        content: `{"conversationId":"${nestedId}","logAbsoluteUri":"file://${deepLog}"}`,
      },
    ]);

    const wfLog = writeTaskLog(
      root,
      parentId,
      "task-185.log",
      [
        "- [phase] Batching",
        `- [agent:research] Batch 1: done (${workerId}): ok`,
        "Output:",
        "Line 1",
        "",
        "Line 2",
      ].join("\n"),
    );

    writeTranscript(root, parentId, [
      {
        step_index: 10,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-01T23:35:44Z",
        tool_calls: [{ name: "run_workflow", args: { Description: "\"Nested WF\"" } }],
      },
      {
        step_index: 11,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-01T23:35:45Z",
        content: `task id: ${parentId}/task-185\nTask logs are available at: file://${wfLog}`,
      },
    ]);

    const wfDetail = await getAgySubagentDetail(
      parentId,
      `workflow:${parentId}/task-185`,
      { brainRoot: root },
    );
    expect(wfDetail?.finalOutput).toBe("Line 1\n\nLine 2");

    const deepDetail = await getAgySubagentDetail(parentId, nestedId, {
      brainRoot: root,
    });
    expect(deepDetail).not.toBeNull();
    expect(deepDetail!.summary.parentId).toBe(workerId);
    expect(deepDetail!.summary.status).toBe("failed");
    expect(deepDetail!.steps[0]!.toolCalls[0]!.status).toBe("running");
  });

  it("surfaces full send_message report as finalOutput instead of short closing stub, and expands send_message body via transcript_full.jsonl", async () => {
    const root = makeBrainRoot();
    const fullReport = [
      "# Adversarial Code Review — Layer 4",
      "",
      "## Important Findings (6)",
      "1. `bonuses.weapon_power` evaluates raw weapon power instead of computed bonus.",
      "2. Fallback defaults to zero when explicit keys exist.",
    ].join("\n");

    const subLog = writeTranscript(root, subId, [
      {
        step_index: 120,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-06T23:10:00Z",
        truncated_fields: ["tool_calls"],
        tool_calls: [
          {
            name: "send_message",
            args: {
              Message:
                '"# Adversarial Code Review — Layer 4\\n\\n## Important Findings (6)... [truncated]',
              Recipient: `"${parentId}"`,
            },
          },
        ],
      },
      {
        step_index: 121,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-06T23:10:00Z",
        content: "Message sent.",
      },
      {
        step_index: 122,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-06T23:10:02Z",
        content:
          "Review complete and sent to the parent agent via `send_message` (0 Critical, 6 Important, 10 Minor findings).",
      },
    ]);

    // Write sibling transcript_full.jsonl with untruncated send_message payload
    writeFileSync(
      join(
        root,
        subId,
        ".system_generated",
        "logs",
        "transcript_full.jsonl",
      ),
      [
        JSON.stringify({
          step_index: 120,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            {
              name: "send_message",
              args: { Message: fullReport, Recipient: parentId },
            },
          ],
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    writeTranscript(root, parentId, [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-06T23:00:00Z",
        tool_calls: [
          {
            name: "invoke_subagent",
            args: { Role: '"Adversarial Reviewer"', TypeName: '"research"' },
          },
        ],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-06T23:00:01Z",
        content: `Created the following subagent:\n{"conversationId": "${subId}", "logAbsoluteUri": "file://${subLog}"}`,
      },
    ]);

    // Case 1: without parent messages file, transcript_full.jsonl supplies full report
    const detailFromFull = await getAgySubagentDetail(parentId, subId, {
      brainRoot: root,
    });
    expect(detailFromFull).not.toBeNull();
    expect(detailFromFull!.finalOutput).toBe(fullReport);
    const sendCall = detailFromFull!.steps[0]!.toolCalls[0]!;
    expect(sendCall.name).toBe("send_message");
    expect(sendCall.summary).toBe("# Adversarial Code Review — Layer 4");
    expect(sendCall.outputPreview).toContain("bonuses.weapon_power");

    // Case 2: parent undelivered message file also supplies full report
    const undeliveredDir = join(
      root,
      parentId,
      ".system_generated",
      "messages",
      "undelivered",
    );
    mkdirSync(undeliveredDir, { recursive: true });
    writeFileSync(
      join(undeliveredDir, "msg-1.json"),
      JSON.stringify({
        sender: subId,
        timestamp: "2026-12-06T23:10:01Z",
        content: `${fullReport}\n\n## Minor Findings (10)`,
      }),
      "utf8",
    );

    const detailFromParentMsg = await getAgySubagentDetail(parentId, subId, {
      brainRoot: root,
    });
    expect(detailFromParentMsg!.finalOutput).toContain("## Minor Findings (10)");
  });
});
