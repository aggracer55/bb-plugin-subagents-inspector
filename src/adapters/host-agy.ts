import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LIMITS,
  capList,
  sortChildSubagents,
  sortSubagents,
  truncateChars,
  truncateText,
  type SubagentDetail,
  type SubagentStatus,
  type SubagentStep,
  type SubagentSummary,
  type SubagentTokens,
  type SubagentToolCall,
} from "../types.js";

export interface AgyAdapterOptions {
  brainRoot?: string;
  parentThreadActive?: boolean;
}

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/u;
const WORKFLOW_TASK_ID_RE = /task id:\s*([^\s\r\n]+)/iu;
const TASK_LOG_URI_RE = /Task logs are available at:\s*(file:\/\/[^\s\r\n]+)/iu;
const WORKFLOW_AGENT_LINE_RE =
  /^-\s+\[agent:([^\]]+)\]\s+(.+?):\s+(done|running|failed|error)\s+\(([0-9a-f-]{8,64})\)(?::\s*(.*))?$/iu;

export function resolveAgyBrainRoot(override?: string): string {
  if (override && override.trim() !== "") return resolve(override);
  const envRoot = process.env["AGY_APP_DATA_DIR"]?.trim();
  if (envRoot) return resolve(join(envRoot, "brain"));
  return resolve(join(homedir(), ".gemini", "antigravity-cli", "brain"));
}

function isLexicallyInside(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Confines `candidate` strictly beneath `root` after resolving symlinks.
 * Returns `false` if `root` does not exist, if `candidate` is a broken symlink,
 * or if the canonical path escapes `realpathSync(root)`.
 */
function isConfinedRealPath(
  root: string,
  candidate: string,
  allowMissingLeaf = false,
): boolean {
  let realRoot: string;
  try {
    realRoot = realpathSync(resolve(root));
  } catch {
    return false;
  }

  const resolvedCandidate = resolve(candidate);
  if (!isLexicallyInside(resolve(root), resolvedCandidate)) {
    return false;
  }

  try {
    const realCandidate = realpathSync(resolvedCandidate);
    return isLexicallyInside(realRoot, realCandidate);
  } catch {
    if (!allowMissingLeaf) return false;
    // Walk up to nearest existing ancestor and verify its realpath stays inside realRoot
    let cur = dirname(resolvedCandidate);
    while (cur !== dirname(cur)) {
      if (existsSync(cur)) {
        try {
          const realAncestor = realpathSync(cur);
          return (
            realAncestor === realRoot ||
            isLexicallyInside(realRoot, realAncestor)
          );
        } catch {
          return false;
        }
      }
      cur = dirname(cur);
    }
    return false;
  }
}

function resolveConfinedFileUri(root: string, uri: string): string | null {
  if (!uri.startsWith("file://")) return null;
  try {
    const filePath = resolve(fileURLToPath(uri));
    if (!isConfinedRealPath(root, filePath, false)) return null;
    return realpathSync(filePath);
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function unquoteAgyArg(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      // fall back to trimmed string
    }
  }
  return trimmed;
}

interface RawTranscriptLine {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  model?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  thinking?: string;
  content?: string;
  truncated_fields?: string[];
  tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
}

function unescapeTruncatedJsonString(raw: string): string {
  const stripped = raw.startsWith('"') ? raw.slice(1) : raw;
  return stripped
    .replace(/\\r\\n/gu, "\n")
    .replace(/\\n/gu, "\n")
    .replace(/\\t/gu, "\t")
    .replace(/\\"/gu, '"')
    .replace(/\\\\/gu, "\\");
}

function extractMessageArg(args: Record<string, unknown> | undefined): {
  text: string | null;
  looksTruncated: boolean;
} {
  if (!args) return { text: null, looksTruncated: false };
  const raw = args.Message ?? args.message;
  if (typeof raw !== "string") return { text: null, looksTruncated: false };
  const trimmed = raw.trim();
  if (trimmed === "") return { text: null, looksTruncated: false };
  if (trimmed.startsWith('"')) {
    if (trimmed.endsWith('"')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === "string") {
          const looksTruncated = parsed.includes("... [truncated]") || parsed.endsWith("...[truncated]");
          return { text: parsed, looksTruncated };
        }
      } catch {
        // fall through to truncated unescape
      }
    }
    return { text: unescapeTruncatedJsonString(trimmed), looksTruncated: true };
  }
  const looksTruncated = trimmed.includes("... [truncated]") || trimmed.endsWith("...[truncated]");
  return { text: trimmed, looksTruncated };
}

function summarizeMessageFirstLine(message: string): string {
  for (const line of message.split(/\r?\n/u)) {
    const clean = line.trim();
    if (clean !== "") {
      return truncateChars(clean, LIMITS.maxToolSummaryChars).value;
    }
  }
  return "";
}

function loadFullTranscriptByStep(
  brainRoot: string,
  logPath: string,
): Map<number, RawTranscriptLine> | null {
  if (basename(logPath) !== "transcript.jsonl") return null;
  const fullPath = resolve(join(dirname(logPath), "transcript_full.jsonl"));
  const records = parseJsonlSafe(brainRoot, fullPath);
  if (records.length === 0) return null;
  const byStep = new Map<number, RawTranscriptLine>();
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!;
    const key = typeof rec.step_index === "number" ? rec.step_index : i;
    byStep.set(key, rec);
  }
  return byStep;
}

function parseJsonlSafe(brainRoot: string, filePath: string): RawTranscriptLine[] {
  if (!isConfinedRealPath(brainRoot, filePath, false)) return [];
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const records: RawTranscriptLine[] = [];
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "object" && parsed !== null) {
        records.push(parsed as RawTranscriptLine);
      }
    } catch {
      // Ignore malformed / concurrently flushed trailing line
    }
  }
  return records;
}

interface CompletionMessage {
  timestamp: string | null;
  content: string | null;
}

function readParentMessages(
  brainRoot: string,
  convId: string,
): Map<string, CompletionMessage> {
  const result = new Map<string, CompletionMessage>();
  if (!SAFE_ID_RE.test(convId)) return result;
  const msgDir = join(brainRoot, convId, ".system_generated", "messages");
  const candidateDirs = [msgDir, join(msgDir, "undelivered")];

  for (const dir of candidateDirs) {
    if (!isConfinedRealPath(brainRoot, dir, false)) continue;
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of files) {
      if (!name.endsWith(".json") || name === "read.json") continue;
      const p = join(dir, name);
      if (!isConfinedRealPath(brainRoot, p, false)) continue;
      try {
        const data = asRecord(JSON.parse(readFileSync(p, "utf8")));
        if (!data) continue;
        const sender = typeof data.sender === "string" ? data.sender : null;
        if (!sender) continue;
        const timestamp = typeof data.timestamp === "string" ? data.timestamp : null;
        const content = typeof data.content === "string" ? data.content : null;
        const prev = result.get(sender);
        if (
          !prev ||
          (timestamp && (!prev.timestamp || timestamp > prev.timestamp))
        ) {
          result.set(sender, { timestamp, content });
        }
      } catch {
        // ignore corrupted message file
      }
    }
  }
  return result;
}

interface DiscoveredSubagentCall {
  kind: "subagent";
  conversationId: string;
  logPath: string;
  parentId: string | null;
  role: string;
  typeName: string | null;
  requestedModel: string | null;
  prompt: string | null;
  startedAt: string | null;
}

interface DiscoveredWorkflowCall {
  kind: "workflow";
  id: string;
  taskId: string;
  taskLogPath: string;
  parentId: string | null;
  description: string;
  scriptPath: string | null;
  startedAt: string | null;
}

type DiscoveredCall = DiscoveredSubagentCall | DiscoveredWorkflowCall;

function extractCreatedSubagentJson(content: string): {
  conversationId: string;
  logAbsoluteUri: string | null;
} | null {
  const braceStart = content.indexOf("{");
  const braceEnd = content.lastIndexOf("}");
  if (braceStart === -1 || braceEnd <= braceStart) return null;
  const candidate = content.slice(braceStart, braceEnd + 1);
  try {
    const parsed = asRecord(JSON.parse(candidate));
    if (!parsed) return null;
    const cid =
      typeof parsed.conversationId === "string" ? parsed.conversationId : null;
    if (!cid || !SAFE_ID_RE.test(cid)) return null;
    const uri =
      typeof parsed.logAbsoluteUri === "string" ? parsed.logAbsoluteUri : null;
    return { conversationId: cid, logAbsoluteUri: uri };
  } catch {
    return null;
  }
}

function discoverCallsInTranscript(
  brainRoot: string,
  parentNodeId: string | null,
  lines: readonly RawTranscriptLine[],
): DiscoveredCall[] {
  const discovered: DiscoveredCall[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const rec = lines[i]!;
    if (rec.type !== "PLANNER_RESPONSE" || !Array.isArray(rec.tool_calls)) {
      continue;
    }

    const genericOutputs: RawTranscriptLine[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const nxt = lines[j]!;
      if (nxt.type === "PLANNER_RESPONSE" || nxt.type === "USER_INPUT") break;
      if (nxt.type === "GENERIC") genericOutputs.push(nxt);
    }

    const usedGenericIndices = new Set<number>();

    for (let tcIdx = 0; tcIdx < rec.tool_calls.length; tcIdx++) {
      const tc = rec.tool_calls[tcIdx];
      const name = tc?.name ?? "";
      if (name !== "invoke_subagent" && name !== "run_workflow") {
        // Reserve positional slot for non-subagent tool calls when count aligns
        if (tcIdx < genericOutputs.length) usedGenericIndices.add(tcIdx);
        continue;
      }

      // Prefer exact positional output first; only scan unclaimed outputs if positional didn't match
      const candidateIndices: number[] = [];
      if (tcIdx < genericOutputs.length && !usedGenericIndices.has(tcIdx)) {
        candidateIndices.push(tcIdx);
      }
      for (let g = 0; g < genericOutputs.length; g++) {
        if (g !== tcIdx && !usedGenericIndices.has(g)) {
          candidateIndices.push(g);
        }
      }

      if (name === "invoke_subagent") {
        const args = tc?.args ?? {};
        const role =
          unquoteAgyArg(args.Role) ??
          unquoteAgyArg(args.TypeName) ??
          "Subagent";
        const typeName = unquoteAgyArg(args.TypeName);
        const requestedModel = unquoteAgyArg(args.Model);
        const prompt = unquoteAgyArg(args.Prompt);

        for (const gIdx of candidateIndices) {
          const out = genericOutputs[gIdx]!;
          if (typeof out.content !== "string") continue;
          const created = extractCreatedSubagentJson(out.content);
          if (!created || seenIds.has(created.conversationId)) continue;

          const defaultLogPath = resolve(
            join(
              brainRoot,
              created.conversationId,
              ".system_generated",
              "logs",
              "transcript.jsonl",
            ),
          );
          let logPath: string | null = null;
          if (created.logAbsoluteUri !== null) {
            logPath = resolveConfinedFileUri(brainRoot, created.logAbsoluteUri);
            if (logPath === null) {
              usedGenericIndices.add(gIdx);
              break;
            }
          } else if (isConfinedRealPath(brainRoot, defaultLogPath, true)) {
            logPath = defaultLogPath;
          }
          if (logPath === null) {
            usedGenericIndices.add(gIdx);
            break;
          }

          usedGenericIndices.add(gIdx);
          seenIds.add(created.conversationId);
          discovered.push({
            kind: "subagent",
            conversationId: created.conversationId,
            logPath,
            parentId: parentNodeId,
            role,
            typeName,
            requestedModel,
            prompt,
            startedAt: rec.created_at ?? out.created_at ?? null,
          });
          break;
        }
      } else if (name === "run_workflow") {
        const args = tc?.args ?? {};
        const description = unquoteAgyArg(args.Description) ?? "Workflow";
        const scriptPath = unquoteAgyArg(args.ScriptPath);

        for (const gIdx of candidateIndices) {
          const out = genericOutputs[gIdx]!;
          if (typeof out.content !== "string") continue;
          const uriMatch = TASK_LOG_URI_RE.exec(out.content);
          const taskIdMatch = WORKFLOW_TASK_ID_RE.exec(out.content);
          if (!uriMatch || !taskIdMatch) continue;
          const taskId = taskIdMatch[1]!.trim();
          const confinedPath = resolveConfinedFileUri(
            brainRoot,
            uriMatch[1]!.trim(),
          );
          if (!confinedPath) {
            usedGenericIndices.add(gIdx);
            break;
          }
          const wfId = `workflow:${taskId}`;
          if (seenIds.has(wfId)) continue;
          usedGenericIndices.add(gIdx);
          seenIds.add(wfId);
          discovered.push({
            kind: "workflow",
            id: wfId,
            taskId,
            taskLogPath: confinedPath,
            parentId: parentNodeId,
            description,
            scriptPath,
            startedAt: rec.created_at ?? out.created_at ?? null,
          });
          break;
        }
      }
    }
  }

  return discovered;
}

function summarizeAgyToolArgs(args: Record<string, unknown> | undefined): string {
  if (!args) return "";
  for (const key of [
    "Path",
    "path",
    "CommandLine",
    "Query",
    "query",
    "Role",
    "Description",
    "Url",
    "url",
  ]) {
    const val = unquoteAgyArg(args[key]);
    if (val) return truncateChars(val, LIMITS.maxToolSummaryChars).value;
  }
  const entries = Object.entries(args)
    .slice(0, 3)
    .map(([k, v]) => `${k}=${unquoteAgyArg(v) ?? String(v)}`);
  return truncateChars(entries.join(", "), LIMITS.maxToolSummaryChars).value;
}

function stripGenericHeader(content: string): string {
  const lines = content.split(/\r?\n/u);
  let start = 0;
  while (
    start < lines.length &&
    (lines[start]!.startsWith("Created At:") ||
      lines[start]!.startsWith("Completed At:"))
  ) {
    start += 1;
  }
  return lines.slice(start).join("\n").trim();
}

function parseGenericDurationMs(content: string): number | null {
  const created = /Created At:\s*([^\r\n]+)/u.exec(content)?.[1];
  const completed = /Completed At:\s*([^\r\n]+)/u.exec(content)?.[1];
  if (!created || !completed) return null;
  const diff = Date.parse(completed) - Date.parse(created);
  return Number.isFinite(diff) && diff >= 0 ? Math.round(diff) : null;
}

function buildSubagentDetailFromTranscript(
  brainRoot: string,
  call: DiscoveredSubagentCall,
  completionMsg: CompletionMessage | undefined,
  parentThreadActive: boolean,
  depth: number,
  visited: Set<string>,
): { detail: SubagentDetail; nestedCalls: DiscoveredCall[]; watchPaths: string[] } {
  const lines = parseJsonlSafe(brainRoot, call.logPath);
  const steps: SubagentStep[] = [];
  let truncated = false;
  let model: string | null = call.requestedModel;
  let totalInput = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let hasTokens = false;
  let turnIndex = 1;
  let seenAssistantReply = false;
  let finalOutput: string | null = null;
  let calledSendMessage = false;
  let lastSentMessage: string | null = null;
  let fullTranscriptByStep: Map<number, RawTranscriptLine> | null | undefined =
    undefined;
  let lastTimestamp: string | null = call.startedAt;
  let latestActivity: string | null = null;
  let lastPlannerHadTools = false;
  let lastPlannerRunning = false;
  let lastPlannerFailed = false;

  for (let i = 0; i < lines.length; i++) {
    const rec = lines[i]!;
    if (rec.created_at) lastTimestamp = rec.created_at;

    if (rec.type === "USER_INPUT" && seenAssistantReply) {
      turnIndex += 1;
      continue;
    }

    if (rec.type !== "PLANNER_RESPONSE") continue;

    if (rec.model) model = rec.model;
    if (typeof rec.input_tokens === "number" && Number.isFinite(rec.input_tokens)) {
      totalInput += Math.max(0, Math.round(rec.input_tokens));
      hasTokens = true;
    }
    if (typeof rec.output_tokens === "number" && Number.isFinite(rec.output_tokens)) {
      totalOutput += Math.max(0, Math.round(rec.output_tokens));
      hasTokens = true;
    }
    if (
      typeof rec.cache_read_tokens === "number" &&
      Number.isFinite(rec.cache_read_tokens)
    ) {
      totalCacheRead += Math.max(0, Math.round(rec.cache_read_tokens));
      hasTokens = true;
    }

    let thinking: string | null = null;
    if (typeof rec.thinking === "string" && rec.thinking.trim() !== "") {
      const b = truncateText(rec.thinking.trim(), LIMITS.maxThinkingBytes);
      thinking = b.value;
      if (b.truncated) truncated = true;
      latestActivity = "Thinking…";
    }

    let text: string | null = null;
    if (typeof rec.content === "string" && rec.content.trim() !== "") {
      const b = truncateText(rec.content.trim(), LIMITS.maxPromptOrOutputBytes);
      text = b.value;
      if (b.truncated) truncated = true;
      finalOutput = text;
      seenAssistantReply = true;
      latestActivity = "Responding…";
    }

    const genericOutputs: RawTranscriptLine[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const nxt = lines[j]!;
      if (nxt.type === "PLANNER_RESPONSE" || nxt.type === "USER_INPUT") break;
      if (nxt.type === "GENERIC") genericOutputs.push(nxt);
    }

    const toolCalls: SubagentToolCall[] = [];
    const rawCalls = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];
    const toolCallsTruncated =
      Array.isArray(rec.truncated_fields) &&
      rec.truncated_fields.includes("tool_calls");
    for (let t = 0; t < rawCalls.length; t++) {
      const tc = rawCalls[t]!;
      const name = tc?.name ?? "tool";
      let summary = summarizeAgyToolArgs(tc?.args);
      const outRec = genericOutputs[t];
      const outStatus =
        outRec === undefined
          ? "running"
          : outRec.status === "RUNNING"
            ? "running"
            : outRec.status === "ERROR" || outRec.status === "FAILED"
              ? "failed"
              : "completed";
      let outputPreview: string | null = null;
      let durationMs: number | null = null;
      if (typeof outRec?.content === "string") {
        durationMs = parseGenericDurationMs(outRec.content);
        const cleaned = stripGenericHeader(outRec.content);
        if (cleaned !== "") {
          const b = truncateText(cleaned, LIMITS.maxToolOutputBytes);
          outputPreview = b.value;
          if (b.truncated) truncated = true;
        }
      }

      if (name === "send_message") {
        calledSendMessage = true;
        let { text: sentMsg, looksTruncated } = extractMessageArg(tc?.args);
        if (toolCallsTruncated || looksTruncated) {
          if (fullTranscriptByStep === undefined) {
            fullTranscriptByStep = loadFullTranscriptByStep(brainRoot, call.logPath);
          }
          const stepKey = typeof rec.step_index === "number" ? rec.step_index : i;
          const fullCall = fullTranscriptByStep?.get(stepKey)?.tool_calls?.[t];
          const fullExtracted = extractMessageArg(fullCall?.args);
          if (fullExtracted.text) {
            sentMsg = fullExtracted.text;
          }
        }
        if (sentMsg) {
          lastSentMessage = sentMsg;
          const firstLine = summarizeMessageFirstLine(sentMsg);
          if (firstLine) summary = firstLine;
          if (outStatus !== "failed") {
            const b = truncateText(sentMsg, LIMITS.maxToolOutputBytes);
            outputPreview = b.value;
            if (b.truncated) truncated = true;
          }
        }
      }

      toolCalls.push({
        id: `${rec.step_index ?? i}-tc-${t}`,
        name,
        summary,
        status: outStatus,
        durationMs,
        outputPreview,
      });
      latestActivity = summary ? `${name} ${summary}` : name;
    }

    const recStatusUpper = (rec.status ?? "").toUpperCase();
    const stepFailed = recStatusUpper === "ERROR" || recStatusUpper === "FAILED";
    const stepRunning =
      !stepFailed &&
      (recStatusUpper === "RUNNING" || toolCalls.some((c) => c.status === "running"));

    lastPlannerHadTools = toolCalls.length > 0;
    lastPlannerRunning = stepRunning;
    lastPlannerFailed = stepFailed;

    steps.push({
      index:
        typeof rec.step_index === "number" && rec.step_index >= 0
          ? rec.step_index + 1
          : steps.length + 1,
      turnIndex,
      timestamp: rec.created_at ?? null,
      status: stepFailed ? "failed" : stepRunning ? "running" : "completed",
      model: rec.model ?? model,
      thinking,
      text,
      toolCalls,
    });
  }

  // Antigravity subagents typically send their full report via `send_message`
  // (saved untruncated in parent's `.system_generated/messages/*.json` and `transcript_full.jsonl`)
  // and finish with a short closing line ("Review complete and sent...").
  const parentReport = completionMsg?.content?.trim() || null;
  const sentReport = lastSentMessage?.trim() || null;
  const preferredReport =
    parentReport &&
    (!finalOutput ||
      parentReport.length > finalOutput.length ||
      (calledSendMessage && finalOutput.length < 300))
      ? parentReport
      : sentReport &&
          (!finalOutput ||
            sentReport.length > finalOutput.length ||
            finalOutput.length < 300)
        ? sentReport
        : null;
  if (preferredReport) {
    const b = truncateText(preferredReport, LIMITS.maxPromptOrOutputBytes);
    finalOutput = b.value;
    if (b.truncated) truncated = true;
  }

  // Nested subagents & workflows spawned by this subagent (depth < maxNestingDepth)
  const nextVisited = new Set(visited);
  nextVisited.add(call.conversationId);

  const nestedCalls =
    depth < LIMITS.maxNestingDepth
      ? discoverCallsInTranscript(brainRoot, call.conversationId, lines).filter(
          (nc) => !nextVisited.has(nc.kind === "subagent" ? nc.conversationId : nc.id),
        )
      : [];
  const childMessages =
    nestedCalls.length > 0
      ? readParentMessages(brainRoot, call.conversationId)
      : new Map<string, CompletionMessage>();
  const childSummaries: SubagentSummary[] = [];
  const watchPaths = [call.logPath];

  for (const nc of nestedCalls) {
    if (nc.kind === "subagent") {
      const built = buildSubagentDetailFromTranscript(
        brainRoot,
        nc,
        childMessages.get(nc.conversationId),
        parentThreadActive,
        depth + 1,
        nextVisited,
      );
      childSummaries.push(built.detail.summary);
      watchPaths.push(...built.watchPaths);
    } else {
      const built = buildWorkflowDetail(
        brainRoot,
        nc,
        childMessages.get(nc.taskId),
        parentThreadActive,
      );
      childSummaries.push(built.detail.summary);
      watchPaths.push(...built.watchPaths);
    }
  }

  // Determine status
  let status: SubagentStatus = "running";
  if (lastPlannerFailed) {
    status = "failed";
  } else if (completionMsg) {
    status = "completed";
  } else if (
    !lastPlannerRunning &&
    !lastPlannerHadTools &&
    finalOutput !== null
  ) {
    status = "completed";
  } else if (!parentThreadActive) {
    let recentlyModified = false;
    try {
      const mtime = statSync(call.logPath).mtimeMs;
      recentlyModified = Date.now() - mtime < 120_000;
    } catch {
      recentlyModified = false;
    }
    status = recentlyModified ? "running" : steps.length > 0 ? "completed" : "unknown";
  }

  const finishedAt =
    status === "completed" || status === "failed"
      ? completionMsg?.timestamp ?? lastTimestamp
      : null;
  let durationMs: number | null = null;
  if (call.startedAt && finishedAt) {
    const diff = Date.parse(finishedAt) - Date.parse(call.startedAt);
    if (Number.isFinite(diff) && diff >= 0) durationMs = Math.round(diff);
  }

  if (status === "completed") latestActivity = "Completed";
  if (status === "failed") latestActivity = "Failed";
  const toolCallCount = steps.reduce((acc, s) => acc + s.toolCalls.length, 0);
  const cappedSteps = capList(steps, LIMITS.maxSteps, true);
  const cappedChildren = capList(
    sortChildSubagents(childSummaries),
    LIMITS.maxChildren,
    false,
  );
  if (cappedSteps.truncated || cappedChildren.truncated) truncated = true;

  let boundedPrompt: string | null = null;
  if (call.prompt) {
    const b = truncateText(call.prompt, LIMITS.maxPromptOrOutputBytes);
    boundedPrompt = b.value;
    if (b.truncated) truncated = true;
  }

  const tokens: SubagentTokens | null = hasTokens
    ? { input: totalInput, output: totalOutput, cacheRead: totalCacheRead }
    : null;

  const summary: SubagentSummary = {
    id: call.conversationId,
    parentId: call.parentId,
    source: "agy",
    kind: "subagent",
    title: truncateChars(call.role, 200).value,
    subagentType: call.typeName,
    model,
    status,
    startedAt: call.startedAt,
    finishedAt,
    durationMs,
    stepCount: steps.length,
    toolCallCount,
    childCount: childSummaries.length,
    runningChildCount: childSummaries.filter((c) => c.status === "running").length,
    latestActivity: latestActivity
      ? truncateChars(latestActivity, 160).value
      : null,
    tokens,
  };

  return {
    detail: {
      summary,
      prompt: boundedPrompt,
      finalOutput,
      steps: cappedSteps.items,
      children: cappedChildren.items,
      truncated,
    },
    nestedCalls,
    watchPaths,
  };
}

interface ParsedWorkflowWorker {
  conversationId: string;
  title: string;
  agentType: string;
  status: SubagentStatus;
  outputPreview: string | null;
}

function buildWorkflowDetail(
  brainRoot: string,
  call: DiscoveredWorkflowCall,
  completionMsg: CompletionMessage | undefined,
  parentThreadActive: boolean,
): {
  detail: SubagentDetail;
  workers: Map<string, ParsedWorkflowWorker>;
  watchPaths: string[];
} {
  let rawLog = "";
  try {
    if (isConfinedRealPath(brainRoot, call.taskLogPath, false)) {
      rawLog = readFileSync(call.taskLogPath, "utf8");
    }
  } catch {
    rawLog = "";
  }

  const steps: SubagentStep[] = [];
  const workers = new Map<string, ParsedWorkflowWorker>();
  let truncated = false;
  let finalOutput: string | null = null;
  let latestActivity: string | null = null;
  let hasFailedLine = false;

  const lines = rawLog.split(/\r?\n/u);
  let outputSectionLines: string[] | null = null;

  for (const line of lines) {
    if (outputSectionLines !== null) {
      outputSectionLines.push(line);
      continue;
    }

    const trimmed = line.trim();
    if (trimmed === "") continue;

    if (trimmed === "Output:") {
      outputSectionLines = [];
      continue;
    }

    const agentMatch = WORKFLOW_AGENT_LINE_RE.exec(trimmed);
    if (agentMatch) {
      const agentType = agentMatch[1]!.trim();
      const title = agentMatch[2]!.trim();
      const rawStatus = agentMatch[3]!.toLowerCase();
      const convId = agentMatch[4]!.trim();
      const preview = agentMatch[5]?.trim() || null;

      if (SAFE_ID_RE.test(convId)) {
        const workerStatus: SubagentStatus =
          rawStatus === "done"
            ? "completed"
            : rawStatus === "running"
              ? "running"
              : "failed";
        workers.set(convId, {
          conversationId: convId,
          title,
          agentType,
          status: workerStatus,
          outputPreview: preview,
        });
      }
      continue;
    }

    if (/^(?:error|traceback|failed):/iu.test(trimmed)) {
      hasFailedLine = true;
    }

    const cleanLine = trimmed.replace(/^-\s+/u, "");
    latestActivity = cleanLine;
    const bounded = truncateText(cleanLine, LIMITS.maxThinkingBytes);
    if (bounded.truncated) truncated = true;
    steps.push({
      index: steps.length + 1,
      turnIndex: 1,
      timestamp: null,
      status: hasFailedLine ? "failed" : "completed",
      model: null,
      thinking: null,
      text: bounded.value,
      toolCalls: [],
    });
  }

  if (outputSectionLines && outputSectionLines.length > 0) {
    const b = truncateText(
      outputSectionLines.join("\n").trim(),
      LIMITS.maxPromptOrOutputBytes,
    );
    finalOutput = b.value;
    if (b.truncated) truncated = true;
  } else if (completionMsg?.content) {
    const b = truncateText(
      completionMsg.content.trim(),
      LIMITS.maxPromptOrOutputBytes,
    );
    finalOutput = b.value;
    if (b.truncated) truncated = true;
  }

  const childSummaries: SubagentSummary[] = [];
  for (const w of workers.values()) {
    const workerLog = resolve(
      join(
        brainRoot,
        w.conversationId,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      ),
    );
    if (!isConfinedRealPath(brainRoot, workerLog, true)) continue;
    childSummaries.push({
      id: w.conversationId,
      parentId: call.id,
      source: "agy",
      kind: "subagent",
      title: truncateChars(w.title, 200).value,
      subagentType: w.agentType,
      model: null,
      status: w.status,
      startedAt: call.startedAt,
      finishedAt: null,
      durationMs: null,
      stepCount: 0,
      toolCallCount: 0,
      childCount: 0,
      runningChildCount: 0,
      latestActivity:
        w.status === "completed"
          ? "Completed"
          : w.status === "failed"
            ? "Failed"
            : "Running…",
      tokens: null,
    });
  }

  const runningChildren = childSummaries.filter((c) => c.status === "running").length;
  let status: SubagentStatus = "running";
  if (hasFailedLine) {
    status = "failed";
  } else if (completionMsg || finalOutput !== null) {
    status = "completed";
  } else if (!parentThreadActive) {
    let recentlyModified = false;
    try {
      const mtime = statSync(call.taskLogPath).mtimeMs;
      recentlyModified = Date.now() - mtime < 120_000;
    } catch {
      recentlyModified = false;
    }
    status = recentlyModified ? "running" : "completed";
  }

  const finishedAt =
    status === "completed" || status === "failed"
      ? completionMsg?.timestamp ?? null
      : null;
  let durationMs: number | null = null;
  if (call.startedAt && finishedAt) {
    const diff = Date.parse(finishedAt) - Date.parse(call.startedAt);
    if (Number.isFinite(diff) && diff >= 0) durationMs = Math.round(diff);
  }

  const cappedSteps = capList(steps, LIMITS.maxSteps, true);
  const cappedChildren = capList(
    sortChildSubagents(childSummaries),
    LIMITS.maxChildren,
    false,
  );
  if (cappedSteps.truncated || cappedChildren.truncated) truncated = true;

  const summary: SubagentSummary = {
    id: call.id,
    parentId: call.parentId,
    source: "agy",
    kind: "workflow",
    title: truncateChars(call.description, 200).value,
    subagentType: "workflow",
    model: null,
    status,
    startedAt: call.startedAt,
    finishedAt,
    durationMs,
    stepCount: steps.length,
    toolCallCount: 0,
    childCount: childSummaries.length,
    runningChildCount: runningChildren,
    latestActivity: latestActivity
      ? truncateChars(latestActivity, 160).value
      : status === "completed"
        ? "Completed"
        : status === "failed"
          ? "Failed"
          : "Running…",
    tokens: null,
  };

  return {
    detail: {
      summary,
      prompt: call.scriptPath ? `Workflow script: ${call.scriptPath}` : null,
      finalOutput,
      steps: cappedSteps.items,
      children: cappedChildren.items,
      truncated,
    },
    workers,
    watchPaths: [call.taskLogPath],
  };
}

export interface AgyListResult {
  summaries: SubagentSummary[];
  truncated: boolean;
  watchPaths: string[];
  warning: string | null;
}

export async function listAgySubagents(
  providerThreadId: string,
  opts: AgyAdapterOptions = {},
): Promise<AgyListResult> {
  if (!SAFE_ID_RE.test(providerThreadId)) {
    return { summaries: [], truncated: false, watchPaths: [], warning: null };
  }
  const brainRoot = resolveAgyBrainRoot(opts.brainRoot);
  const parentTranscript = resolve(
    join(brainRoot, providerThreadId, ".system_generated", "logs", "transcript.jsonl"),
  );
  if (!isConfinedRealPath(brainRoot, parentTranscript, false)) {
    return { summaries: [], truncated: false, watchPaths: [], warning: null };
  }

  const parentLines = parseJsonlSafe(brainRoot, parentTranscript);
  const calls = discoverCallsInTranscript(brainRoot, null, parentLines);
  const messages = readParentMessages(brainRoot, providerThreadId);
  const parentActive = opts.parentThreadActive ?? false;

  const watchPaths = new Set<string>([
    parentTranscript,
    join(brainRoot, providerThreadId, ".system_generated", "messages"),
  ]);
  const summaries: SubagentSummary[] = [];
  const rootVisited = new Set<string>([providerThreadId]);

  for (const call of calls) {
    if (call.kind === "subagent") {
      const built = buildSubagentDetailFromTranscript(
        brainRoot,
        call,
        messages.get(call.conversationId),
        parentActive,
        1,
        rootVisited,
      );
      summaries.push(built.detail.summary);
      for (const wp of built.watchPaths) watchPaths.add(wp);
    } else {
      const built = buildWorkflowDetail(
        brainRoot,
        call,
        messages.get(call.taskId),
        parentActive,
      );
      summaries.push(built.detail.summary);
      for (const wp of built.watchPaths) watchPaths.add(wp);
    }
  }

  const sorted = sortSubagents(summaries);
  const capped = capList(sorted, LIMITS.maxTopLevel, false);
  return {
    summaries: capped.items,
    truncated: capped.truncated,
    watchPaths: Array.from(watchPaths),
    warning: null,
  };
}

export async function getAgySubagentDetail(
  providerThreadId: string,
  subagentId: string,
  opts: AgyAdapterOptions = {},
): Promise<SubagentDetail | null> {
  if (!SAFE_ID_RE.test(providerThreadId)) return null;
  const brainRoot = resolveAgyBrainRoot(opts.brainRoot);
  const parentTranscript = resolve(
    join(brainRoot, providerThreadId, ".system_generated", "logs", "transcript.jsonl"),
  );
  if (!isConfinedRealPath(brainRoot, parentTranscript, false)) {
    return null;
  }

  const parentLines = parseJsonlSafe(brainRoot, parentTranscript);
  const calls = discoverCallsInTranscript(brainRoot, null, parentLines);
  const messages = readParentMessages(brainRoot, providerThreadId);
  const parentActive = opts.parentThreadActive ?? false;

  const buildWorkerDetail = (
    workflowId: string,
    startedAt: string | null,
    worker: ParsedWorkflowWorker,
    depth: number,
    visited: Set<string>,
  ) => {
    const workerLog = resolve(
      join(
        brainRoot,
        worker.conversationId,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      ),
    );
    if (!isConfinedRealPath(brainRoot, workerLog, false)) return null;
    const workerCall: DiscoveredSubagentCall = {
      kind: "subagent",
      conversationId: worker.conversationId,
      logPath: workerLog,
      parentId: workflowId,
      role: worker.title,
      typeName: worker.agentType,
      requestedModel: null,
      prompt: null,
      startedAt,
    };
    const workerBuilt = buildSubagentDetailFromTranscript(
      brainRoot,
      workerCall,
      worker.status === "completed"
        ? { timestamp: null, content: worker.outputPreview }
        : undefined,
      parentActive,
      depth,
      visited,
    );
    if (worker.status === "failed") {
      workerBuilt.detail.summary.status = "failed";
    }
    return workerBuilt;
  };

  const searchCalls = (
    list: readonly DiscoveredCall[],
    msgs: Map<string, CompletionMessage>,
    depth: number,
    visited: Set<string>,
  ): SubagentDetail | null => {
    // Fast pass: check direct ID matches before parsing unrelated sibling transcripts
    for (const call of list) {
      if (call.kind === "subagent" && call.conversationId === subagentId) {
        return buildSubagentDetailFromTranscript(
          brainRoot,
          call,
          msgs.get(call.conversationId),
          parentActive,
          depth,
          visited,
        ).detail;
      }
      if (call.kind === "workflow" && call.id === subagentId) {
        return buildWorkflowDetail(
          brainRoot,
          call,
          msgs.get(call.taskId),
          parentActive,
        ).detail;
      }
    }

    // Second pass: search workflow workers and nested subagent trees (up to maxNestingDepth)
    for (const call of list) {
      if (call.kind === "workflow") {
        const built = buildWorkflowDetail(
          brainRoot,
          call,
          msgs.get(call.taskId),
          parentActive,
        );
        const directWorker = built.workers.get(subagentId);
        if (directWorker) {
          const workerBuilt = buildWorkerDetail(
            call.id,
            call.startedAt,
            directWorker,
            depth + 1,
            visited,
          );
          return workerBuilt?.detail ?? null;
        }
        // Depth-3 drill-down inside any workflow worker's own nested subagents
        if (depth + 1 < LIMITS.maxNestingDepth) {
          for (const worker of built.workers.values()) {
            const workerLog = resolve(
              join(
                brainRoot,
                worker.conversationId,
                ".system_generated",
                "logs",
                "transcript.jsonl",
              ),
            );
            if (!isConfinedRealPath(brainRoot, workerLog, false)) continue;
            const workerLines = parseJsonlSafe(brainRoot, workerLog);
            const workerNested = discoverCallsInTranscript(
              brainRoot,
              worker.conversationId,
              workerLines,
            );
            if (workerNested.length === 0) continue;
            const nextVisited = new Set(visited);
            nextVisited.add(worker.conversationId);
            const workerMsgs = readParentMessages(brainRoot, worker.conversationId);
            const found = searchCalls(
              workerNested,
              workerMsgs,
              depth + 2,
              nextVisited,
            );
            if (found) return found;
          }
        }
      } else if (depth < LIMITS.maxNestingDepth) {
        if (visited.has(call.conversationId)) continue;
        const childLines = parseJsonlSafe(brainRoot, call.logPath);
        const nested = discoverCallsInTranscript(
          brainRoot,
          call.conversationId,
          childLines,
        );
        if (nested.length === 0) continue;
        const nextVisited = new Set(visited);
        nextVisited.add(call.conversationId);
        const nestedMsgs = readParentMessages(brainRoot, call.conversationId);
        const found = searchCalls(nested, nestedMsgs, depth + 1, nextVisited);
        if (found) return found;
      }
    }
    return null;
  };

  return searchCalls(calls, messages, 1, new Set([providerThreadId]));
}
