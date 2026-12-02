import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import {
  LIMITS,
  capList,
  sortSubagents,
  truncateChars,
  truncateText,
  type SubagentDetail,
  type SubagentStatus,
  type SubagentStep,
  type SubagentSummary,
  type SubagentToolCall,
} from "../types.js";

export interface KimiAdapterOptions {
  homes?: string[];
  parentThreadActive?: boolean;
}

export interface KimiListResult {
  summaries: SubagentSummary[];
  truncated: boolean;
  watchPaths: string[];
  warning: string | null;
}

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{3,128}$/u;

function resolveKimiHomes(override?: string[]): string[] {
  if (override) return override.map((h) => resolve(h));
  const homes: string[] = [];
  const envHome = process.env["KIMI_CODE_HOME"]?.trim();
  if (envHome) homes.push(resolve(envHome));
  homes.push(resolve(join(homedir(), ".kimi-code")));
  homes.push(resolve(join(homedir(), ".kimi")));
  return [...new Set(homes)];
}

function isLexicallyInside(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function isConfinedRealPath(root: string, candidate: string): boolean {
  let realRoot: string;
  try {
    realRoot = realpathSync(resolve(root));
  } catch {
    return false;
  }
  const resolvedCandidate = resolve(candidate);
  if (!isLexicallyInside(resolve(root), resolvedCandidate)) return false;
  try {
    const realCandidate = realpathSync(resolvedCandidate);
    return isLexicallyInside(realRoot, realCandidate);
  } catch {
    return false;
  }
}

function findKimiSessionDir(
  homes: readonly string[],
  providerThreadId: string,
): { home: string; sessionDir: string } | null {
  if (!SAFE_ID_RE.test(providerThreadId)) return null;
  const bareId = providerThreadId.startsWith("session_")
    ? providerThreadId.slice("session_".length)
    : providerThreadId;
  const targetNames = new Set([providerThreadId, bareId]);

  for (const home of homes) {
    const sessionsRoot = join(home, "sessions");
    if (!isConfinedRealPath(home, sessionsRoot)) continue;
    let workspaces: string[];
    try {
      workspaces = readdirSync(sessionsRoot);
    } catch {
      continue;
    }
    for (const ws of workspaces) {
      const wsPath = join(sessionsRoot, ws);
      if (!isConfinedRealPath(home, wsPath)) continue;
      if (targetNames.has(ws)) {
        return { home, sessionDir: wsPath };
      }
      let entries: string[];
      try {
        entries = readdirSync(wsPath);
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (targetNames.has(entry)) {
          const full = join(wsPath, entry);
          if (isConfinedRealPath(home, full)) {
            return { home, sessionDir: full };
          }
        }
      }
    }
  }
  return null;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function asStr(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

function parseKimiSubagentFile(
  home: string,
  filePath: string,
  parentThreadActive: boolean,
): SubagentDetail | null {
  const id = basename(filePath, ".jsonl");
  if (!SAFE_ID_RE.test(id)) return null;
  if (!isConfinedRealPath(home, filePath)) return null;

  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return null;
  }

  const steps: SubagentStep[] = [];
  let prompt: string | null = null;
  let finalOutput: string | null = null;
  let model: string | null = null;
  let startedAt: string | null = null;
  let lastAt: string | null = null;
  let latestActivity: string | null = null;
  let truncated = false;

  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec: Record<string, unknown> | null = null;
    try {
      rec = asRecord(JSON.parse(trimmed));
    } catch {
      continue;
    }
    if (!rec) continue;
    const ts = asStr(rec.timestamp) ?? asStr(rec.created_at);
    if (ts && !startedAt) startedAt = ts;
    if (ts) lastAt = ts;
    const role = (asStr(rec.role) ?? "").toLowerCase();
    const recModel = asStr(rec.model);
    if (recModel) model = recModel;

    if (role === "user" && prompt === null) {
      const c = asStr(rec.content);
      if (c) {
        const b = truncateText(c, LIMITS.maxPromptOrOutputBytes);
        prompt = b.value;
        if (b.truncated) truncated = true;
      }
      continue;
    }

    if (role === "assistant" || rec.reasoning || rec.thinking || rec.tool_calls) {
      const thinkingRaw = asStr(rec.reasoning) ?? asStr(rec.thinking);
      let thinking: string | null = null;
      if (thinkingRaw) {
        const b = truncateText(thinkingRaw, LIMITS.maxThinkingBytes);
        thinking = b.value;
        if (b.truncated) truncated = true;
        latestActivity = "Thinking…";
      }
      const contentRaw = asStr(rec.content);
      let text: string | null = null;
      if (contentRaw) {
        const b = truncateText(contentRaw, LIMITS.maxPromptOrOutputBytes);
        text = b.value;
        if (b.truncated) truncated = true;
        finalOutput = text;
        latestActivity = "Responding…";
      }
      const toolCalls: SubagentToolCall[] = [];
      if (Array.isArray(rec.tool_calls)) {
        for (let i = 0; i < rec.tool_calls.length; i++) {
          const tc = asRecord(rec.tool_calls[i]);
          if (!tc) continue;
          const name = asStr(tc.name) ?? "tool";
          const args = asRecord(tc.arguments);
          const summary = args
            ? truncateChars(
                asStr(args.path) ??
                  asStr(args.command) ??
                  JSON.stringify(args),
                LIMITS.maxToolSummaryChars,
              ).value
            : "";
          toolCalls.push({
            id: asStr(tc.id) ?? `kimi-tc-${steps.length}-${i}`,
            name,
            summary,
            status: "completed",
            durationMs: null,
            outputPreview: null,
          });
          latestActivity = summary ? `${name} ${summary}` : name;
        }
      }
      steps.push({
        index: steps.length + 1,
        turnIndex: 1,
        timestamp: ts,
        status: "completed",
        model,
        thinking,
        text,
        toolCalls,
      });
    }
  }

  let status: SubagentStatus = finalOutput ? "completed" : "running";
  if (status === "running" && !parentThreadActive) {
    try {
      const mtime = statSync(filePath).mtimeMs;
      if (Date.now() - mtime > 120_000) status = "completed";
    } catch {
      status = "unknown";
    }
  }

  const finishedAt = status === "completed" ? lastAt : null;
  let durationMs: number | null = null;
  if (startedAt && finishedAt) {
    const diff = Date.parse(finishedAt) - Date.parse(startedAt);
    if (Number.isFinite(diff) && diff >= 0) durationMs = Math.round(diff);
  }

  const toolCallCount = steps.reduce((acc, s) => acc + s.toolCalls.length, 0);
  const cappedSteps = capList(steps, LIMITS.maxSteps, true);
  if (cappedSteps.truncated) truncated = true;

  const title = prompt
    ? truncateChars(prompt.split(/\r?\n/u)[0] ?? id, 80).value
    : id;

  const summary: SubagentSummary = {
    id,
    parentId: null,
    source: "kimi-code",
    kind: "subagent",
    title,
    subagentType: null,
    model,
    status,
    startedAt,
    finishedAt,
    durationMs,
    stepCount: steps.length,
    toolCallCount,
    childCount: 0,
    runningChildCount: 0,
    latestActivity:
      status === "completed"
        ? "Completed"
        : latestActivity
          ? truncateChars(latestActivity, 160).value
          : "Running…",
    tokens: null,
  };

  return {
    summary,
    prompt,
    finalOutput,
    steps: cappedSteps.items,
    children: [],
    truncated,
  };
}

export async function listKimiSubagents(
  providerThreadId: string,
  opts: KimiAdapterOptions = {},
): Promise<KimiListResult> {
  const homes = resolveKimiHomes(opts.homes);
  const found = findKimiSessionDir(homes, providerThreadId);
  if (!found) {
    return { summaries: [], truncated: false, watchPaths: [], warning: null };
  }
  const subDir = join(found.sessionDir, "subagents");
  if (!isConfinedRealPath(found.home, subDir) || !existsSync(subDir)) {
    return {
      summaries: [],
      truncated: false,
      watchPaths: [found.sessionDir],
      warning: null,
    };
  }
  let files: string[];
  try {
    files = readdirSync(subDir).filter(
      (f) => f.endsWith(".jsonl") && SAFE_ID_RE.test(basename(f, ".jsonl")),
    );
  } catch {
    return { summaries: [], truncated: false, watchPaths: [], warning: null };
  }

  const summaries: SubagentSummary[] = [];
  for (const name of files) {
    const full = join(subDir, name);
    const detail = parseKimiSubagentFile(
      found.home,
      full,
      opts.parentThreadActive ?? false,
    );
    if (detail) summaries.push(detail.summary);
  }
  const sorted = sortSubagents(summaries);
  const capped = capList(sorted, LIMITS.maxTopLevel, false);
  return {
    summaries: capped.items,
    truncated: capped.truncated,
    watchPaths: [subDir],
    warning: null,
  };
}

export async function getKimiSubagentDetail(
  providerThreadId: string,
  subagentId: string,
  opts: KimiAdapterOptions = {},
): Promise<SubagentDetail | null> {
  if (!SAFE_ID_RE.test(subagentId)) return null;
  const homes = resolveKimiHomes(opts.homes);
  const found = findKimiSessionDir(homes, providerThreadId);
  if (!found) return null;
  const filePath = resolve(join(found.sessionDir, "subagents", `${subagentId}.jsonl`));
  return parseKimiSubagentFile(
    found.home,
    filePath,
    opts.parentThreadActive ?? false,
  );
}
