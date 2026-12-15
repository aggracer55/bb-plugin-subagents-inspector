import {
  closeSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import {
  LIMITS,
  capList,
  sortChildSubagents,
  sortSubagents,
  truncateChars,
  truncateText,
  type SubagentDetail,
  type SubagentStatus,
  type SubagentSummary,
} from "../types.js";

export interface ZcodeAdapterOptions {
  homes?: string[];
  parentThreadActive?: boolean;
}

export interface ZcodeListResult {
  summaries: SubagentSummary[];
  truncated: boolean;
  watchPaths: string[];
  warning: string | null;
}

const SAFE_THREAD_ID_RE = /^[a-zA-Z0-9_-]{3,128}$/u;
const SAFE_AGENT_SUFFIX_RE = /^[a-zA-Z0-9_-]{1,128}$/u;
const STALE_RUNNING_MS = 120_000;
const OUTPUT_READ_BUFFER_BYTES = LIMITS.maxPromptOrOutputBytes + 1024;

function resolveZcodeHomes(override?: string[]): string[] {
  if (override) return override.map((h) => resolve(h));
  const homes: string[] = [];
  const envHome = process.env["ZCODE_HOME"]?.trim();
  if (envHome) homes.push(resolve(envHome));
  homes.push(resolve(join(homedir(), ".zcode")));
  return [...new Set(homes)];
}

function isLexicallyInside(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function isExistingDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isConfinedRealPath(root: string, candidate: string): boolean {
  const resolvedRoot = resolve(root);
  let realRoot: string;
  try {
    realRoot = realpathSync(resolvedRoot);
  } catch {
    return false;
  }
  const resolvedCandidate = resolve(candidate);
  if (
    !isLexicallyInside(resolvedRoot, resolvedCandidate) &&
    !isLexicallyInside(realRoot, resolvedCandidate)
  ) {
    return false;
  }
  try {
    const realCandidate = realpathSync(resolvedCandidate);
    return isLexicallyInside(realRoot, realCandidate);
  } catch {
    return false;
  }
}

function findZcodeAgentsDir(
  homes: readonly string[],
  providerThreadId: string,
): { agentsDir: string | null; fallbackWatchPaths: string[] } {
  if (!SAFE_THREAD_ID_RE.test(providerThreadId)) {
    return { agentsDir: null, fallbackWatchPaths: [] };
  }
  const fallbackWatchPaths: string[] = [];
  for (const home of homes) {
    const agentsRoot = join(home, "cli", "agents");
    const agentsDir = join(agentsRoot, providerThreadId);
    if (isConfinedRealPath(home, agentsDir) && isExistingDir(agentsDir)) {
      return { agentsDir, fallbackWatchPaths: [] };
    }
    if (isConfinedRealPath(home, agentsRoot) && isExistingDir(agentsRoot)) {
      fallbackWatchPaths.push(agentsRoot);
    }
  }
  return { agentsDir: null, fallbackWatchPaths };
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function asStr(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

function asNonNegInt(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0
    ? Math.round(v)
    : null;
}

function toIso(v: unknown): string | null {
  if (typeof v === "number" && Number.isFinite(v)) {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof v === "string" && v.trim() !== "") {
    const parsed = Date.parse(v);
    if (!Number.isFinite(parsed)) return null;
    const d = new Date(parsed);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

function normalizeAgentId(raw: unknown, fallbackSuffix: string): string {
  const candidate = asStr(raw)?.trim();
  if (candidate) {
    const bare = candidate.startsWith("agent_")
      ? candidate.slice("agent_".length)
      : candidate;
    if (SAFE_AGENT_SUFFIX_RE.test(bare)) {
      return candidate;
    }
  }
  return `agent_${fallbackSuffix}`;
}

function resolveAgentKey<T>(
  map: ReadonlyMap<string, T>,
  rawId: string,
): string | null {
  const trimmed = rawId.trim();
  if (!trimmed) return null;
  if (map.has(trimmed)) return trimmed;
  const bare = trimmed.startsWith("agent_")
    ? trimmed.slice("agent_".length)
    : trimmed;
  if (!SAFE_AGENT_SUFFIX_RE.test(bare)) return null;
  if (map.has(`agent_${bare}`)) return `agent_${bare}`;
  if (map.has(bare)) return bare;
  return null;
}

function mapZcodeStatus(raw: unknown): SubagentStatus {
  const lower = typeof raw === "string" ? raw.toLowerCase() : "";
  if (lower === "running" || lower === "parked" || lower === "queued") {
    return "running";
  }
  if (lower === "completed" || lower === "done" || lower === "succeeded") {
    return "completed";
  }
  if (
    lower === "failed" ||
    lower === "error" ||
    lower === "cancelled" ||
    lower === "canceled"
  ) {
    return "failed";
  }
  return "unknown";
}

function readBoundedPrefix(
  filePath: string,
  maxReadBytes: number,
): { text: string; exceededFile: boolean } | null {
  let fd: number | null = null;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size === 0) return null;
    const toRead = Math.min(st.size, maxReadBytes);
    const buf = Buffer.allocUnsafe(toRead);
    fd = openSync(filePath, "r");
    let offset = 0;
    while (offset < toRead) {
      const n = readSync(fd, buf, offset, toRead - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const text = buf.subarray(0, offset).toString("utf8");
    return { text, exceededFile: st.size > offset };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function readAgentOutput(
  metaDir: string,
  meta: Record<string, unknown>,
): { text: string; exceededFile: boolean } | null {
  const candidates = [
    asStr(meta.outputFile),
    asStr(meta.taskOutputFile),
    join(metaDir, "output.txt"),
    join(metaDir, "task.output"),
  ];
  for (const rawCandidate of candidates) {
    if (!rawCandidate) continue;
    const c = isAbsolute(rawCandidate)
      ? rawCandidate
      : join(metaDir, rawCandidate);
    if (!isConfinedRealPath(metaDir, c)) continue;
    const res = readBoundedPrefix(c, OUTPUT_READ_BUFFER_BYTES);
    if (res && res.text.trim() !== "") return res;
  }
  return null;
}

interface ParsedZcodeAgent {
  detail: SubagentDetail;
  dirSuffix: string;
  agentDir: string;
  meta: Record<string, unknown>;
  parentSessionId: string | null;
}

function parseZcodeAgentDir(
  agentsDir: string,
  agentDir: string,
  parentThreadActive: boolean,
): ParsedZcodeAgent | null {
  const dirName = basename(agentDir);
  const id = dirName.startsWith("agent_")
    ? dirName.slice("agent_".length)
    : dirName;
  if (!SAFE_AGENT_SUFFIX_RE.test(id)) return null;
  if (!isConfinedRealPath(agentsDir, agentDir)) return null;

  const metaPath = join(agentDir, "metadata.json");
  if (!isConfinedRealPath(agentDir, metaPath)) return null;

  let meta: Record<string, unknown> | null = null;
  try {
    meta = asRecord(JSON.parse(readFileSync(metaPath, "utf8")));
  } catch {
    return null;
  }
  if (!meta) return null;

  const agentId = normalizeAgentId(meta.agentId, id);
  const promptRaw = asStr(meta.prompt);
  let prompt: string | null = null;
  let truncated = false;
  if (promptRaw) {
    const bounded = truncateText(promptRaw, LIMITS.maxPromptOrOutputBytes);
    prompt = bounded.value;
    if (bounded.truncated) truncated = true;
  }

  const profile = asRecord(meta.profileSnapshot);
  const subagentType = asStr(profile?.name) ?? asStr(meta.profileId);
  const rawTitle =
    asStr(meta.description) ??
    (prompt
      ? truncateChars(
          prompt
            .split(/\r?\n/u)
            .map((l) => l.trim())
            .find(Boolean) ?? agentId,
          80,
        ).value
      : agentId);
  const title = truncateChars(rawTitle, 200).value;

  let status = mapZcodeStatus(meta.status);
  if (status === "running" && !parentThreadActive) {
    try {
      const mtime = statSync(metaPath).mtimeMs;
      if (Date.now() - mtime > STALE_RUNNING_MS) status = "completed";
    } catch {
      status = "unknown";
    }
  }

  const startedAt = toIso(meta.createdAt);
  const finishedAt =
    status === "completed" || status === "failed"
      ? (toIso(meta.completedAt) ?? toIso(meta.updatedAt))
      : null;

  let durationMs = asNonNegInt(meta.totalDurationMs);
  if (durationMs === null && startedAt && finishedAt) {
    const diff = Date.parse(finishedAt) - Date.parse(startedAt);
    if (Number.isFinite(diff) && diff >= 0) durationMs = Math.round(diff);
  }

  const usage = asRecord(meta.usage);
  const inputTokens = usage ? asNonNegInt(usage.inputTokens) : null;
  const outputTokens = usage ? asNonNegInt(usage.outputTokens) : null;
  const cacheReadTokens = usage ? asNonNegInt(usage.cacheReadTokens) : null;
  const tokens =
    inputTokens !== null || outputTokens !== null || cacheReadTokens !== null
      ? {
          input: inputTokens,
          output: outputTokens,
          cacheRead: cacheReadTokens,
        }
      : null;

  const latestActivity =
    status === "completed"
      ? "Completed"
      : status === "failed"
        ? "Failed"
        : status === "unknown"
          ? null
          : typeof meta.status === "string" &&
              meta.status.toLowerCase() === "parked"
            ? "Waiting on background work…"
            : "Running…";

  const summary: SubagentSummary = {
    id: agentId,
    parentId: null,
    source: "zcode",
    kind: "subagent",
    title,
    subagentType,
    model: null,
    status,
    startedAt,
    finishedAt,
    durationMs,
    stepCount: 0,
    toolCallCount: asNonNegInt(meta.totalToolUseCount) ?? 0,
    childCount: 0,
    runningChildCount: 0,
    latestActivity,
    tokens,
  };

  return {
    detail: {
      summary,
      prompt,
      finalOutput: null,
      steps: [],
      children: [],
      truncated,
    },
    dirSuffix: id,
    agentDir,
    meta,
    parentSessionId: asStr(meta.parentSessionId),
  };
}

function loadZcodeAgents(
  agentsDir: string,
  parentThreadActive: boolean,
): Map<string, ParsedZcodeAgent> {
  let entries: string[];
  try {
    entries = readdirSync(agentsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith("agent_"))
      .map((e) => e.name)
      .sort();
  } catch {
    return new Map();
  }

  const parsedMap = new Map<string, ParsedZcodeAgent>();
  for (const name of entries) {
    const parsed = parseZcodeAgentDir(
      agentsDir,
      join(agentsDir, name),
      parentThreadActive,
    );
    if (!parsed) continue;
    let id = parsed.detail.summary.id;
    if (parsedMap.has(id)) {
      const fallbackId = `agent_${parsed.dirSuffix}`;
      if (parsedMap.has(fallbackId)) continue;
      id = fallbackId;
      parsed.detail.summary.id = id;
    }
    parsedMap.set(id, parsed);
  }

  // First pass: resolve raw parent links for nested subagents ("sess_subagent_<parentAgentId>")
  const rawParentByChild = new Map<string, string>();
  for (const [childId, parsed] of parsedMap) {
    const parentSession = parsed.parentSessionId;
    if (!parentSession || !parentSession.startsWith("sess_subagent_")) continue;
    const rawParentId = parentSession.slice("sess_subagent_".length);
    const resolvedParentId = resolveAgentKey(parsedMap, rawParentId);
    if (!resolvedParentId || resolvedParentId === childId) continue;
    rawParentByChild.set(childId, resolvedParentId);
  }

  // Second pass: break cycles (length >= 2) and enforce LIMITS.maxNestingDepth
  const childrenByParent = new Map<string, SubagentSummary[]>();
  const excludedTooDeep = new Set<string>();

  for (const childId of parsedMap.keys()) {
    const directParent = rawParentByChild.get(childId);
    if (!directParent) continue;

    // Walk up the ancestor chain to detect cycles and compute nesting depth
    const visited = new Set<string>([childId]);
    let curr: string | undefined = directParent;
    let depth = 0;
    let hasCycle = false;

    while (curr !== undefined) {
      if (visited.has(curr)) {
        hasCycle = true;
        break;
      }
      visited.add(curr);
      depth += 1;
      curr = rawParentByChild.get(curr);
    }

    if (hasCycle) {
      // Break the cycle cleanly: keep this node as a top-level entry instead of hiding the whole cycle
      rawParentByChild.delete(childId);
      continue;
    }

    if (depth > LIMITS.maxNestingDepth) {
      excludedTooDeep.add(childId);
      continue;
    }

    const childParsed = parsedMap.get(childId)!;
    childParsed.detail.summary.parentId = directParent;
    const list = childrenByParent.get(directParent) ?? [];
    list.push(childParsed.detail.summary);
    childrenByParent.set(directParent, list);
  }

  for (const id of excludedTooDeep) {
    parsedMap.delete(id);
  }

  for (const [parentId, children] of childrenByParent) {
    const parentParsed = parsedMap.get(parentId);
    if (!parentParsed) continue;
    parentParsed.detail.summary.childCount = children.length;
    parentParsed.detail.summary.runningChildCount = children.filter(
      (c) => c.status === "running",
    ).length;
    const sortedChildren = sortChildSubagents(children);
    const cappedChildren = capList(sortedChildren, LIMITS.maxChildren, false);
    parentParsed.detail.children = cappedChildren.items;
    if (cappedChildren.truncated) parentParsed.detail.truncated = true;
  }

  return parsedMap;
}

export function getZcodeWatchPaths(
  providerThreadId: string,
  opts: ZcodeAdapterOptions = {},
): string[] {
  const homes = resolveZcodeHomes(opts.homes);
  const { agentsDir, fallbackWatchPaths } = findZcodeAgentsDir(
    homes,
    providerThreadId,
  );
  return agentsDir ? [agentsDir] : fallbackWatchPaths;
}

export async function listZcodeSubagents(
  providerThreadId: string,
  opts: ZcodeAdapterOptions = {},
): Promise<ZcodeListResult> {
  const homes = resolveZcodeHomes(opts.homes);
  const { agentsDir, fallbackWatchPaths } = findZcodeAgentsDir(
    homes,
    providerThreadId,
  );
  if (!agentsDir) {
    return {
      summaries: [],
      truncated: false,
      watchPaths: fallbackWatchPaths,
      warning: null,
    };
  }

  const parsedMap = loadZcodeAgents(agentsDir, opts.parentThreadActive ?? false);
  const topLevel = Array.from(parsedMap.values())
    .map((p) => p.detail.summary)
    .filter((s) => s.parentId === null);
  const sorted = sortSubagents(topLevel);
  const capped = capList(sorted, LIMITS.maxTopLevel, false);

  return {
    summaries: capped.items,
    truncated: capped.truncated,
    watchPaths: [agentsDir],
    warning: null,
  };
}

export async function getZcodeSubagentDetail(
  providerThreadId: string,
  subagentId: string,
  opts: ZcodeAdapterOptions = {},
): Promise<SubagentDetail | null> {
  const bareId = subagentId.startsWith("agent_")
    ? subagentId.slice("agent_".length)
    : subagentId;
  if (!SAFE_AGENT_SUFFIX_RE.test(bareId)) return null;

  const homes = resolveZcodeHomes(opts.homes);
  const { agentsDir } = findZcodeAgentsDir(homes, providerThreadId);
  if (!agentsDir) return null;

  const parsedMap = loadZcodeAgents(agentsDir, opts.parentThreadActive ?? false);
  const key = resolveAgentKey(parsedMap, subagentId);
  if (!key) return null;

  const target = parsedMap.get(key)!;
  const outputRes = readAgentOutput(target.agentDir, target.meta);
  if (outputRes) {
    const bounded = truncateText(outputRes.text, LIMITS.maxPromptOrOutputBytes);
    target.detail.finalOutput = bounded.value;
    if (bounded.truncated || outputRes.exceededFile) {
      target.detail.truncated = true;
    }
  }

  return target.detail;
}
