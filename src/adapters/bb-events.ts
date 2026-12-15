import {
  LIMITS,
  capList,
  sortChildSubagents,
  sortSubagents,
  truncateChars,
  truncateText,
  type SubagentDetail,
  type SubagentKind,
  type SubagentStatus,
  type SubagentStep,
  type SubagentSummary,
  type SubagentTokens,
  type SubagentToolCall,
  type SubagentToolCallStatus,
} from "../types.js";

export interface RawBbThreadEvent {
  sequence: number;
  type: string;
  itemId?: string | null;
  itemKind?: string | null;
  parentToolCallId?: string | null;
  providerThreadId?: string | null;
  createdAt?: number | string | null;
  data: unknown;
}

const EXCLUDED_BG_TASK_TYPES = new Set([
  "local_bash",
  "bash",
  "shell",
  "command",
  "terminal",
]);

const WORKFLOW_BG_TASK_TYPES = new Set(["workflow", "local_workflow"]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function toIso(value: number | string | null | undefined): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  return null;
}

function mapStatus(raw: unknown): SubagentStatus {
  if (typeof raw !== "string") return "unknown";
  const lower = raw.toLowerCase();
  if (
    lower === "pending" ||
    lower === "running" ||
    lower === "in_progress" ||
    lower === "inprogress" ||
    lower === "started" ||
    lower === "queued"
  ) {
    return "running";
  }
  if (
    lower === "completed" ||
    lower === "done" ||
    lower === "succeeded" ||
    lower === "skipped"
  ) {
    return "completed";
  }
  if (
    lower === "failed" ||
    lower === "error" ||
    lower === "cancelled" ||
    lower === "canceled" ||
    lower === "aborted" ||
    lower === "interrupted" ||
    lower === "killed" ||
    lower === "stopped"
  ) {
    return "failed";
  }
  return "unknown";
}

function mapStepStatus(status: SubagentStatus): SubagentToolCallStatus {
  if (status === "running") return "running";
  if (status === "failed") return "failed";
  return "completed";
}

function parseRecord(raw: unknown): Record<string, unknown> | null {
  const direct = asRecord(raw);
  if (direct) return direct;
  if (typeof raw === "string" && raw.trim() !== "") {
    try {
      return asRecord(JSON.parse(raw));
    } catch {
      return null;
    }
  }
  return null;
}

function extractToolArguments(
  item: Record<string, unknown>,
): Record<string, unknown> | null {
  return parseRecord(item.arguments) ?? parseRecord(item.input);
}

function summarizeToolArgs(
  item: Record<string, unknown>,
  preparsedArgs?: Record<string, unknown> | null,
): string {
  const kind = asString(item.type) ?? "";
  if (kind === "commandExecution") {
    const cmd = asString(item.command) ?? asString(item.cmd) ?? "";
    return truncateChars(cmd, LIMITS.maxToolSummaryChars).value;
  }
  if (kind === "webFetch") {
    return truncateChars(asString(item.url) ?? "", LIMITS.maxToolSummaryChars).value;
  }
  if (kind === "webSearch" || kind === "search") {
    const queriesJoined = Array.isArray(item.queries)
      ? item.queries.filter((q): q is string => typeof q === "string" && q.trim() !== "").join(", ")
      : null;
    const query =
      asString(item.query) ??
      asString(queriesJoined) ??
      asString(item.pattern) ??
      "";
    return truncateChars(query, LIMITS.maxToolSummaryChars).value;
  }
  if (kind === "fileRead" || kind === "fileChange") {
    const filePath =
      asString(item.path) ??
      asString(item.filePath) ??
      (Array.isArray(item.changes) && item.changes.length > 0
        ? asString(asRecord(item.changes[0])?.path)
        : null) ??
      "";
    return truncateChars(filePath, LIMITS.maxToolSummaryChars).value;
  }
  const args = preparsedArgs !== undefined ? preparsedArgs : extractToolArguments(item);
  if (args) {
    const first =
      asString(args.path) ??
      asString(args.Path) ??
      asString(args.file_path) ??
      asString(args.url) ??
      asString(args.command) ??
      asString(args.query) ??
      asString(args.CommandLine);
    if (first) return truncateChars(first, LIMITS.maxToolSummaryChars).value;
    try {
      return truncateChars(JSON.stringify(args), LIMITS.maxToolSummaryChars).value;
    } catch {
      return "";
    }
  }
  const presentation = asRecord(item.presentation);
  return truncateChars(
    asString(presentation?.title) ?? "",
    LIMITS.maxToolSummaryChars,
  ).value;
}

function extractReasoningText(item: Record<string, unknown>): string | null {
  const parts: string[] = [];
  if (Array.isArray(item.summary)) {
    for (const s of item.summary) {
      if (typeof s === "string" && s.trim() !== "") parts.push(s.trim());
      else {
        const rec = asRecord(s);
        const text = asString(rec?.text);
        if (text) parts.push(text.trim());
      }
    }
  } else if (typeof item.summary === "string" && item.summary.trim() !== "") {
    parts.push(item.summary.trim());
  }
  if (Array.isArray(item.content)) {
    for (const c of item.content) {
      if (typeof c === "string" && c.trim() !== "") parts.push(c.trim());
      else {
        const rec = asRecord(c);
        const text = asString(rec?.text);
        if (text) parts.push(text.trim());
      }
    }
  } else if (typeof item.content === "string" && item.content.trim() !== "") {
    parts.push(item.content.trim());
  } else if (typeof item.text === "string" && item.text.trim() !== "") {
    parts.push(item.text.trim());
  }
  return parts.length > 0 ? parts.join("\n\n") : null;
}

function extractToolOutput(item: Record<string, unknown>): string | null {
  const candidates = [
    item.aggregatedOutput,
    item.resultText,
    item.output,
    item.result,
    item.error,
    item.summary,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim() !== "") return c;
    if (c !== undefined && c !== null && typeof c === "object") {
      try {
        const serialized = JSON.stringify(c);
        if (serialized && serialized !== "{}") return serialized;
      } catch {
        // ignore unserializable
      }
    }
  }
  return null;
}

export function extractProviderThreadId(
  events: readonly RawBbThreadEvent[],
): string | null {
  let fallback: string | null = null;
  for (const event of events) {
    const data = asRecord(event.data);
    const id = asString(event.providerThreadId) ?? asString(data?.providerThreadId);
    if (id === null) continue;
    if (event.type === "thread/identity") return id;
    if (fallback === null) fallback = id;
  }
  return fallback;
}

interface RecordedUsage {
  durationMs: number | null;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
}

interface MutableSubagent {
  id: string;
  parentId: string | null;
  depth: number;
  kind: SubagentKind;
  title: string;
  subagentType: string | null;
  model: string | null;
  status: SubagentStatus;
  startedAt: string | null;
  finishedAt: string | null;
  usageBySource: Map<string, RecordedUsage>;
  explicitToolCallCount: number | null;
  prompt: string | null;
  finalOutput: string | null;
  handbackInvocationIds: Set<string>;
  pendingHandbackByToolId: Map<string, string>;
  turnCount: number;
  invocationIds: Set<string>;
  stepOrder: string[];
  stepsByKey: Map<string, SubagentStep>;
  toolCallKeys: Map<string, { stepKey: string; toolIndex: number }>;
  latestActivity: string | null;
  truncated: boolean;
}

function createMutable(
  id: string,
  parentId: string | null,
  depth: number,
  kind: SubagentKind,
  title: string,
  startedAt: string | null,
): MutableSubagent {
  return {
    id,
    parentId,
    depth,
    kind,
    title,
    subagentType: null,
    model: null,
    status: "running",
    startedAt,
    finishedAt: null,
    usageBySource: new Map(),
    explicitToolCallCount: null,
    prompt: null,
    finalOutput: null,
    handbackInvocationIds: new Set<string>(),
    pendingHandbackByToolId: new Map<string, string>(),
    turnCount: 0,
    invocationIds: new Set<string>(),
    stepOrder: [],
    stepsByKey: new Map<string, SubagentStep>(),
    toolCallKeys: new Map(),
    latestActivity: null,
    truncated: false,
  };
}

function recordUsage(
  target: MutableSubagent,
  sourceKey: string,
  usage: Record<string, unknown> | null,
): void {
  if (!usage) return;
  const durationMs = asNumber(usage.durationMs);
  const input =
    asNumber(usage.inputTokens) ??
    asNumber(usage.input_tokens) ??
    asNumber(usage.input) ??
    asNumber(usage.totalTokens);
  const output =
    asNumber(usage.outputTokens) ??
    asNumber(usage.output_tokens) ??
    asNumber(usage.output);
  const cacheRead =
    asNumber(usage.cacheReadTokens) ??
    asNumber(usage.cache_read_tokens) ??
    asNumber(usage.cacheRead);
  if (
    durationMs === null &&
    input === null &&
    output === null &&
    cacheRead === null
  ) {
    return;
  }
  const prev = target.usageBySource.get(sourceKey);
  target.usageBySource.set(sourceKey, {
    durationMs:
      durationMs !== null && durationMs >= 0
        ? Math.round(durationMs)
        : prev?.durationMs ?? null,
    input: input !== null ? Math.max(0, Math.round(input)) : prev?.input ?? null,
    output: output !== null ? Math.max(0, Math.round(output)) : prev?.output ?? null,
    cacheRead:
      cacheRead !== null
        ? Math.max(0, Math.round(cacheRead))
        : prev?.cacheRead ?? null,
  });
}

function aggregateUsage(target: MutableSubagent): {
  durationMs: number | null;
  tokens: SubagentTokens | null;
} {
  let durationMs: number | null = null;
  let input: number | null = null;
  let output: number | null = null;
  let cacheRead: number | null = null;
  for (const u of target.usageBySource.values()) {
    if (u.durationMs !== null) durationMs = (durationMs ?? 0) + u.durationMs;
    if (u.input !== null) input = (input ?? 0) + u.input;
    if (u.output !== null) output = (output ?? 0) + u.output;
    if (u.cacheRead !== null) cacheRead = (cacheRead ?? 0) + u.cacheRead;
  }
  const tokens =
    input !== null || output !== null || cacheRead !== null
      ? { input, output, cacheRead }
      : null;
  return { durationMs, tokens };
}

function isAllowedTopLevelBackgroundTask(item: Record<string, unknown>): boolean {
  const taskType = (asString(item.taskType) ?? "").toLowerCase();
  if (taskType === "" || EXCLUDED_BG_TASK_TYPES.has(taskType)) {
    return false;
  }
  return (
    taskType.includes("agent") ||
    taskType.includes("subagent") ||
    WORKFLOW_BG_TASK_TYPES.has(taskType) ||
    taskType.includes("workflow")
  );
}

export interface ReducedBbEvents {
  summaries: SubagentSummary[];
  details: Map<string, SubagentDetail>;
  truncated: boolean;
}

export function reduceBbEventsToSubagents(
  events: readonly RawBbThreadEvent[],
): ReducedBbEvents {
  const groups = new Map<string, MutableSubagent>();
  const invocationToGroup = new Map<string, { groupId: string; turnIndex: number }>();

  const ensureStep = (
    group: MutableSubagent,
    stepKey: string,
    turnIndex: number,
    timestamp: string | null,
    status: SubagentToolCallStatus,
  ): SubagentStep => {
    const existing = group.stepsByKey.get(stepKey);
    if (existing) {
      existing.status = status;
      if (timestamp && !existing.timestamp) existing.timestamp = timestamp;
      return existing;
    }
    const step: SubagentStep = {
      index: group.stepOrder.length + 1,
      turnIndex,
      timestamp,
      status,
      model: group.model,
      thinking: null,
      text: null,
      toolCalls: [],
    };
    group.stepOrder.push(stepKey);
    group.stepsByKey.set(stepKey, step);
    return step;
  };

  for (const event of events) {
    const data = asRecord(event.data);
    if (!data) continue;
    const item = asRecord(data.item);
    const ts = toIso(event.createdAt);
    const parentToolCallId =
      asString(event.parentToolCallId) ??
      asString(data.parentToolCallId) ??
      asString(item?.parentToolCallId);

    // 1. Handle agentMessage / reasoning deltas for child items
    if (
      (event.type === "item/agentMessage/delta" ||
        event.type === "item/reasoning/delta" ||
        event.type === "item/reasoning/summaryTextDelta" ||
        event.type === "item/reasoning/textDelta") &&
      parentToolCallId !== null
    ) {
      const mapping = invocationToGroup.get(parentToolCallId);
      if (!mapping) continue;
      const group = groups.get(mapping.groupId);
      if (!group) continue;
      const itemId = asString(data.itemId) ?? asString(event.itemId) ?? `delta-${event.sequence}`;
      const delta = typeof data.delta === "string" ? data.delta : "";
      if (delta === "") continue;

      const isReasoning = event.type.startsWith("item/reasoning/");
      const stepKey = `${isReasoning ? "reason" : "msg"}:${itemId}`;
      const step = ensureStep(group, stepKey, mapping.turnIndex, ts, "running");
      if (isReasoning) {
        const next = (step.thinking ?? "") + delta;
        const bounded = truncateText(next, LIMITS.maxThinkingBytes);
        step.thinking = bounded.value;
        if (bounded.truncated) group.truncated = true;
        group.latestActivity = "Thinking…";
      } else {
        const next = (step.text ?? "") + delta;
        const bounded = truncateText(next, LIMITS.maxPromptOrOutputBytes);
        step.text = bounded.value;
        if (bounded.truncated) group.truncated = true;
        if (!group.handbackInvocationIds.has(parentToolCallId)) {
          group.finalOutput = step.text;
        }
        group.latestActivity = "Responding…";
      }
      continue;
    }

    if (!item) continue;
    const itemType = asString(item.type) ?? asString(event.itemKind);
    const itemId = asString(item.id) ?? asString(event.itemId);
    if (!itemType || !itemId) continue;

    // 2. Delegations (top-level or nested)
    if (itemType === "delegation") {
      const parentMapping =
        parentToolCallId !== null ? invocationToGroup.get(parentToolCallId) : undefined;
      const parentGroup = parentMapping ? groups.get(parentMapping.groupId) : undefined;
      const depth = parentGroup ? parentGroup.depth + 1 : 0;
      if (depth > LIMITS.maxNestingDepth) continue;

      const childRef = asString(item.childRef);
      const groupId = childRef ?? itemId;
      const presentation = asRecord(item.presentation);
      const title =
        asString(item.label) ??
        asString(presentation?.title) ??
        "Subagent";

      let group = groups.get(groupId);
      if (!group) {
        group = createMutable(
          groupId,
          parentGroup ? parentGroup.id : null,
          depth,
          "subagent",
          title,
          ts,
        );
        groups.set(groupId, group);
      } else {
        if (title && title !== "Subagent") group.title = title;
      }

      if (!group.invocationIds.has(itemId)) {
        group.invocationIds.add(itemId);
        group.turnCount += 1;
        invocationToGroup.set(itemId, {
          groupId: group.id,
          turnIndex: group.turnCount,
        });
      }

      const detailType =
        asString(item.subagentType) ?? asString(presentation?.detail);
      if (detailType) group.subagentType = detailType;
      const model = asString(item.model);
      if (model) group.model = model;
      const prompt = asString(item.prompt);
      if (prompt && !group.prompt) {
        const bounded = truncateText(prompt, LIMITS.maxPromptOrOutputBytes);
        group.prompt = bounded.value;
        if (bounded.truncated) group.truncated = true;
      }

      const status = mapStatus(item.status);
      if (status !== "unknown") group.status = status;
      if (status === "completed" || status === "failed") {
        group.finishedAt = ts ?? group.finishedAt;
        group.latestActivity = status === "failed" ? "Failed" : "Completed";
      } else if (status === "running") {
        group.finishedAt = null;
        group.latestActivity = group.latestActivity ?? "Running…";
      }

      const summaryText = asString(item.summary) ?? asString(item.output);
      if (summaryText && !group.handbackInvocationIds.has(itemId)) {
        const bounded = truncateText(summaryText, LIMITS.maxPromptOrOutputBytes);
        group.finalOutput = bounded.value;
        if (bounded.truncated) group.truncated = true;
      }
      recordUsage(group, `del:${itemId}`, asRecord(item.usage));
      continue;
    }

    // 3. Background tasks — exclude bash/shell; merge child metadata; allow standalone agent/workflow
    if (itemType === "backgroundTask") {
      const parentMapping =
        parentToolCallId !== null ? invocationToGroup.get(parentToolCallId) : undefined;
      if (parentMapping) {
        const parentGroup = groups.get(parentMapping.groupId);
        if (parentGroup) {
          recordUsage(parentGroup, `bg:${itemId}`, asRecord(item.usage));
          const summaryText = asString(item.summary);
          if (
            summaryText &&
            !parentGroup.finalOutput &&
            !(
              parentToolCallId !== null &&
              parentGroup.handbackInvocationIds.has(parentToolCallId)
            )
          ) {
            const bounded = truncateText(summaryText, LIMITS.maxPromptOrOutputBytes);
            parentGroup.finalOutput = bounded.value;
            if (bounded.truncated) parentGroup.truncated = true;
          }
          const model = asString(item.model);
          if (model) parentGroup.model = model;
          const bgStatus = mapStatus(item.taskStatus ?? item.status);
          if (bgStatus === "failed") parentGroup.status = "failed";
        }
        continue;
      }

      if (!isAllowedTopLevelBackgroundTask(item)) {
        continue;
      }

      const taskType = (asString(item.taskType) ?? "").toLowerCase();
      const kind: SubagentKind =
        WORKFLOW_BG_TASK_TYPES.has(taskType) || taskType.includes("workflow")
          ? "workflow"
          : "subagent";
      const title =
        asString(item.description) ??
        asString(asRecord(item.presentation)?.title) ??
        (kind === "workflow" ? "Workflow" : "Background agent");
      const groupId = itemId;
      let group = groups.get(groupId);
      if (!group) {
        group = createMutable(groupId, null, 0, kind, title, ts);
        groups.set(groupId, group);
      }
      if (!group.invocationIds.has(itemId)) {
        group.invocationIds.add(itemId);
        group.turnCount = Math.max(1, group.turnCount);
        invocationToGroup.set(itemId, { groupId: group.id, turnIndex: 1 });
      }
      group.subagentType = asString(item.taskType) ?? group.subagentType;
      const model = asString(item.model);
      if (model) group.model = model;
      const status = mapStatus(item.taskStatus ?? item.status);
      if (status !== "unknown") group.status = status;
      if (status === "completed" || status === "failed") {
        group.finishedAt = ts ?? group.finishedAt;
        group.latestActivity = status === "failed" ? "Failed" : "Completed";
      } else {
        group.finishedAt = null;
        group.latestActivity = "Running…";
      }
      recordUsage(group, `bg:${itemId}`, asRecord(item.usage));
      const summaryText = asString(item.summary);
      if (summaryText && !group.handbackInvocationIds.has(itemId)) {
        const bounded = truncateText(summaryText, LIMITS.maxPromptOrOutputBytes);
        group.finalOutput = bounded.value;
        if (bounded.truncated) group.truncated = true;
      }

      // Optional workflow.agents array attached to workflow backgroundTask (BB SDK schema + generic fallback)
      const workflowRec = asRecord(item.workflow);
      const workflowAgents = Array.isArray(workflowRec?.agents)
        ? workflowRec.agents
        : [];
      for (let agentPos = 0; agentPos < workflowAgents.length; agentPos++) {
        const rec = asRecord(workflowAgents[agentPos]);
        if (!rec) continue;
        const explicitId = asString(rec.id) ?? asString(rec.agentId);
        const indexNum = asNumber(rec.index);
        const childId =
          explicitId ??
          (indexNum !== null
            ? `${group.id}:agent:${Math.round(indexNum)}`
            : `${group.id}:agent:${agentPos}`);
        const childTitle = asString(rec.label) ?? asString(rec.name) ?? childId;
        const childStartedAt = toIso(
          typeof rec.startedAt === "number" || typeof rec.startedAt === "string"
            ? rec.startedAt
            : null,
        ) ?? ts;
        let childGroup = groups.get(childId);
        if (!childGroup) {
          childGroup = createMutable(
            childId,
            group.id,
            group.depth + 1,
            "subagent",
            childTitle,
            childStartedAt,
          );
          groups.set(childId, childGroup);
        } else if (childTitle) {
          childGroup.title = childTitle;
        }
        const childStatus = mapStatus(rec.state ?? rec.status);
        if (childStatus !== "unknown") childGroup.status = childStatus;
        if (childStatus === "completed" || childStatus === "failed") {
          childGroup.latestActivity =
            childStatus === "failed" ? "Failed" : "Completed";
        } else if (childStatus === "running") {
          childGroup.latestActivity = "Running…";
        }
        const childType = asString(rec.agentType);
        if (childType) childGroup.subagentType = childType;
        const childModel = asString(rec.model);
        if (childModel) childGroup.model = childModel;
        const childPrompt = asString(rec.promptPreview);
        if (childPrompt && !childGroup.prompt) {
          const bounded = truncateText(childPrompt, LIMITS.maxPromptOrOutputBytes);
          childGroup.prompt = bounded.value;
          if (bounded.truncated) childGroup.truncated = true;
        }
        const childSummary =
          asString(rec.resultPreview) ??
          asString(rec.error) ??
          asString(rec.summary) ??
          asString(rec.output);
        if (childSummary) {
          const bounded = truncateText(childSummary, LIMITS.maxPromptOrOutputBytes);
          childGroup.finalOutput = bounded.value;
          if (bounded.truncated) childGroup.truncated = true;
        }
        const childToolCalls = asNumber(rec.toolCalls);
        if (childToolCalls !== null && childToolCalls >= 0) {
          childGroup.explicitToolCallCount = Math.round(childToolCalls);
        }
        const childUsage: Record<string, unknown> = {
          ...(asRecord(rec.tokens) ?? {}),
          ...(asNumber(rec.durationMs) !== null ? { durationMs: rec.durationMs } : {}),
        };
        recordUsage(childGroup, `wf-agent:${childId}`, childUsage);
      }
      continue;
    }

    // 4. Child activity items attached to a delegation / background agent
    if (parentToolCallId === null) continue;
    const mapping = invocationToGroup.get(parentToolCallId);
    if (!mapping) continue;
    const group = groups.get(mapping.groupId);
    if (!group) continue;

    if (itemType === "reasoning") {
      const thinkingText = extractReasoningText(item);
      const stepKey = `reason:${itemId}`;
      const existing = group.stepsByKey.get(stepKey);
      if (!thinkingText) {
        if (existing && event.type === "item/completed") {
          existing.status = "completed";
        }
        continue;
      }
      const step = ensureStep(
        group,
        stepKey,
        mapping.turnIndex,
        ts,
        event.type === "item/completed" ? "completed" : "running",
      );
      const bounded = truncateText(thinkingText, LIMITS.maxThinkingBytes);
      step.thinking = bounded.value;
      if (bounded.truncated) group.truncated = true;
      group.latestActivity = "Thinking…";
      continue;
    }

    if (itemType === "agentMessage") {
      const text = asString(item.text) ?? asString(item.content);
      const stepKey = `msg:${itemId}`;
      const existing = group.stepsByKey.get(stepKey);
      if (!text) {
        if (existing && event.type === "item/completed") {
          existing.status = "completed";
        }
        continue;
      }
      const step = ensureStep(
        group,
        stepKey,
        mapping.turnIndex,
        ts,
        event.type === "item/completed" ? "completed" : "running",
      );
      const bounded = truncateText(text, LIMITS.maxPromptOrOutputBytes);
      step.text = bounded.value;
      if (bounded.truncated) group.truncated = true;
      if (!group.handbackInvocationIds.has(parentToolCallId)) {
        group.finalOutput = step.text;
      }
      group.latestActivity = "Responding…";
      continue;
    }

    // Tool-like child items: commandExecution, toolCall, fileRead, fileChange, search, webFetch, webSearch, etc.
    const toolName = asString(item.tool) ?? itemType;
    const toolArgs = extractToolArguments(item);
    const toolStatus = mapStepStatus(
      mapStatus(
        item.status ?? (event.type === "item/completed" ? "completed" : "running"),
      ),
    );
    let handbackSummary: string | null = null;
    if (toolName === "SubagentHandback") {
      const explicitMsg = asString(toolArgs?.message);
      if (explicitMsg) {
        const firstLine = explicitMsg
          .split(/\r?\n/u)
          .map((l) => l.trim())
          .find(Boolean);
        if (firstLine) {
          handbackSummary = truncateChars(
            firstLine,
            LIMITS.maxToolSummaryChars,
          ).value;
        }
      }
      if (toolStatus === "failed") {
        group.pendingHandbackByToolId.delete(itemId);
      } else if (toolStatus === "completed") {
        const handbackMsg =
          explicitMsg ?? group.pendingHandbackByToolId.get(itemId) ?? null;
        group.pendingHandbackByToolId.delete(itemId);
        if (handbackMsg) {
          const bounded = truncateText(handbackMsg, LIMITS.maxPromptOrOutputBytes);
          group.finalOutput = bounded.value;
          group.handbackInvocationIds.add(parentToolCallId);
          if (bounded.truncated) group.truncated = true;
        }
      } else if (explicitMsg) {
        group.pendingHandbackByToolId.set(itemId, explicitMsg);
      }
    }
    const summary = handbackSummary ?? summarizeToolArgs(item, toolArgs);
    const rawOut = extractToolOutput(item);
    let outputPreview: string | null = null;
    if (rawOut !== null) {
      const bounded = truncateText(rawOut, LIMITS.maxToolOutputBytes);
      outputPreview = bounded.value;
      if (bounded.truncated) group.truncated = true;
    }

    const existingToolRef = group.toolCallKeys.get(itemId);
    if (existingToolRef) {
      const step = group.stepsByKey.get(existingToolRef.stepKey);
      const existingTc = step?.toolCalls[existingToolRef.toolIndex];
      if (step && existingTc) {
        existingTc.status = toolStatus;
        if (summary) existingTc.summary = summary;
        if (outputPreview !== null) existingTc.outputPreview = outputPreview;
        if (step.timestamp && ts) {
          const diff = Date.parse(ts) - Date.parse(step.timestamp);
          if (Number.isFinite(diff) && diff >= 0) {
            existingTc.durationMs = Math.round(diff);
          }
        }
        step.status = toolStatus;
      }
    } else {
      const stepKey = `tool:${itemId}`;
      const step = ensureStep(group, stepKey, mapping.turnIndex, ts, toolStatus);
      const tc: SubagentToolCall = {
        id: itemId,
        name: toolName,
        summary,
        status: toolStatus,
        durationMs: null,
        outputPreview,
      };
      step.toolCalls.push(tc);
      group.toolCallKeys.set(itemId, {
        stepKey,
        toolIndex: step.toolCalls.length - 1,
      });
    }
    group.latestActivity = summary ? `${toolName} ${summary}` : toolName;
  }

  // Finalize summaries and child links
  const childrenByParent = new Map<string, SubagentSummary[]>();
  const summaryById = new Map<string, SubagentSummary>();

  // Build base summaries first (bottom-up child counts resolved in pass 2)
  const buildSteps = (group: MutableSubagent): { steps: SubagentStep[]; truncated: boolean } => {
    const allSteps = group.stepOrder
      .map((k) => group.stepsByKey.get(k))
      .filter((s): s is SubagentStep => s !== undefined);
    const capped = capList(allSteps, LIMITS.maxSteps, true);
    return { steps: capped.items, truncated: capped.truncated || group.truncated };
  };

  for (const group of groups.values()) {
    const allSteps = group.stepOrder
      .map((k) => group.stepsByKey.get(k))
      .filter((s): s is SubagentStep => s !== undefined);
    const stepToolCalls = allSteps.reduce((acc, s) => acc + s.toolCalls.length, 0);
    const toolCallCount = Math.max(stepToolCalls, group.explicitToolCallCount ?? 0);
    const usage = aggregateUsage(group);
    let durationMs = usage.durationMs;
    if (durationMs === null && group.startedAt && group.finishedAt) {
      const diff = Date.parse(group.finishedAt) - Date.parse(group.startedAt);
      if (Number.isFinite(diff) && diff >= 0) durationMs = Math.round(diff);
    }
    const summary: SubagentSummary = {
      id: group.id,
      parentId: group.parentId,
      source: "bb-events",
      kind: group.kind,
      title: truncateChars(group.title, 200).value,
      subagentType: group.subagentType,
      model: group.model,
      status: group.status,
      startedAt: group.startedAt,
      finishedAt: group.finishedAt,
      durationMs,
      stepCount: allSteps.length,
      toolCallCount,
      childCount: 0,
      runningChildCount: 0,
      latestActivity: group.latestActivity
        ? truncateChars(group.latestActivity, 160).value
        : null,
      tokens: usage.tokens,
    };
    summaryById.set(group.id, summary);
    if (group.parentId !== null) {
      const list = childrenByParent.get(group.parentId) ?? [];
      list.push(summary);
      childrenByParent.set(group.parentId, list);
    }
  }

  // Attach child counts
  for (const [parentId, children] of childrenByParent.entries()) {
    const parentSummary = summaryById.get(parentId);
    if (!parentSummary) continue;
    parentSummary.childCount = children.length;
    parentSummary.runningChildCount = children.filter(
      (c) => c.status === "running",
    ).length;
  }

  const details = new Map<string, SubagentDetail>();
  for (const group of groups.values()) {
    const summary = summaryById.get(group.id)!;
    const { steps, truncated: stepsTruncated } = buildSteps(group);
    const rawChildren = sortChildSubagents(childrenByParent.get(group.id) ?? []);
    const cappedChildren = capList(rawChildren, LIMITS.maxChildren, false);
    details.set(group.id, {
      summary,
      prompt: group.prompt,
      finalOutput: group.finalOutput,
      steps,
      children: cappedChildren.items,
      truncated: stepsTruncated || cappedChildren.truncated,
    });
  }

  const topLevelAll = sortSubagents(
    Array.from(summaryById.values()).filter((s) => s.parentId === null),
  );
  const topLevelCapped = capList(topLevelAll, LIMITS.maxTopLevel, false);

  return {
    summaries: topLevelCapped.items,
    details,
    truncated: topLevelCapped.truncated,
  };
}
