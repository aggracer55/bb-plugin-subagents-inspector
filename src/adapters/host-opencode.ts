import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
  type SubagentToolCallStatus,
} from "../types.js";

export interface OpenCodeAdapterOptions {
  dbPath?: string;
}

export interface OpenCodeListResult {
  summaries: SubagentSummary[];
  truncated: boolean;
  watchPaths: string[];
  warning: string | null;
}

export interface OpenCodeDetailResult {
  detail: SubagentDetail | null;
  warning: string | null;
}

interface SqliteStatementLike {
  all(...params: unknown[]): Array<Record<string, unknown>>;
  get(...params: unknown[]): Record<string, unknown> | undefined;
}

interface SqliteDatabaseLike {
  exec?(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

type DatabaseSyncCtor = new (
  location: string,
  options?: { readOnly?: boolean },
) => SqliteDatabaseLike;

let cachedSqliteCtor: DatabaseSyncCtor | null | undefined = undefined;

async function getDatabaseSyncCtor(): Promise<DatabaseSyncCtor | null> {
  if (cachedSqliteCtor !== undefined) return cachedSqliteCtor;
  try {
    const mod = (await import("node:sqlite")) as {
      DatabaseSync?: DatabaseSyncCtor;
    };
    cachedSqliteCtor = mod.DatabaseSync ?? null;
  } catch {
    cachedSqliteCtor = null;
  }
  return cachedSqliteCtor;
}

export function resolveOpenCodeDbPath(override?: string): string | null {
  if (override && override.trim() !== "") return resolve(override);
  const candidates: string[] = [];
  const xdg = process.env["XDG_DATA_HOME"]?.trim();
  if (xdg) candidates.push(join(xdg, "opencode", "opencode.db"));
  candidates.push(join(homedir(), ".local", "share", "opencode", "opencode.db"));
  candidates.push(
    join(homedir(), "Library", "Application Support", "opencode", "opencode.db"),
  );
  const localAppData = process.env["LOCALAPPDATA"]?.trim();
  if (localAppData) candidates.push(join(localAppData, "opencode", "opencode.db"));
  const appData = process.env["APPDATA"]?.trim();
  if (appData) candidates.push(join(appData, "opencode", "opencode.db"));

  for (const p of candidates) {
    if (existsSync(p)) return resolve(p);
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

function asNum(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function msToIso(ms: unknown): string | null {
  const n = asNum(ms);
  if (n === null || n <= 0) return null;
  const normalized = n < 1e11 ? n * 1000 : n;
  return new Date(normalized).toISOString();
}

interface OpenCodeSessionRow {
  id: string;
  parent_id: string | null;
  title: string | null;
  agent: string | null;
  model: string | null;
  tokens_input: number | null;
  tokens_output: number | null;
  tokens_cache_read: number | null;
  time_created: number | null;
  time_updated: number | null;
  time_busy: number | null;
  time_idle: number | null;
}

interface SchemaTables {
  sessionTable: "session_v2" | "session";
  partTable: "session_part" | "part";
  sessionCols: Set<string>;
  partCols: Set<string>;
}

function detectSchema(db: SqliteDatabaseLike): SchemaTables | null {
  const rows = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
    .all();
  const names = new Set(rows.map((r) => String(r.name ?? "")));
  if (names.has("session_v2") && names.has("session_part")) {
    const sCols = new Set(
      db
        .prepare(`PRAGMA table_info(session_v2)`)
        .all()
        .map((c) => String(c.name ?? "")),
    );
    const pCols = new Set(
      db
        .prepare(`PRAGMA table_info(session_part)`)
        .all()
        .map((c) => String(c.name ?? "")),
    );
    if (sCols.has("id") && sCols.has("parent_id") && pCols.has("session_id") && pCols.has("data")) {
      return {
        sessionTable: "session_v2",
        partTable: "session_part",
        sessionCols: sCols,
        partCols: pCols,
      };
    }
  }
  if (names.has("session") && names.has("part")) {
    const sCols = new Set(
      db
        .prepare(`PRAGMA table_info(session)`)
        .all()
        .map((c) => String(c.name ?? "")),
    );
    const pCols = new Set(
      db
        .prepare(`PRAGMA table_info(part)`)
        .all()
        .map((c) => String(c.name ?? "")),
    );
    if (sCols.has("id") && sCols.has("parent_id") && pCols.has("session_id") && pCols.has("data")) {
      return {
        sessionTable: "session",
        partTable: "part",
        sessionCols: sCols,
        partCols: pCols,
      };
    }
  }
  return null;
}

function normalizeOpenCodeModel(raw: unknown): string | null {
  const s = asStr(raw);
  if (!s) return null;
  if (s.startsWith("{")) {
    try {
      const parsed = asRecord(JSON.parse(s));
      const id = asStr(parsed?.id) ?? asStr(parsed?.modelID);
      if (id) return id;
    } catch {
      // fall through
    }
  }
  return s;
}

const DESIRED_SESSION_COLS = [
  "id",
  "parent_id",
  "title",
  "agent",
  "model",
  "tokens_input",
  "tokens_output",
  "tokens_cache_read",
  "time_created",
  "time_updated",
  "time_busy",
  "time_idle",
] as const;

function mapSessionRow(r: Record<string, unknown>): OpenCodeSessionRow | null {
  const id = asStr(r.id);
  if (!id) return null;
  return {
    id,
    parent_id: asStr(r.parent_id),
    title: asStr(r.title),
    agent: asStr(r.agent),
    model: normalizeOpenCodeModel(r.model),
    tokens_input: asNum(r.tokens_input),
    tokens_output: asNum(r.tokens_output),
    tokens_cache_read: asNum(r.tokens_cache_read),
    time_created: asNum(r.time_created),
    time_updated: asNum(r.time_updated),
    time_busy: asNum(r.time_busy),
    time_idle: asNum(r.time_idle),
  };
}

function sessionSelectCols(schema: SchemaTables): string {
  return DESIRED_SESSION_COLS.filter((c) => schema.sessionCols.has(c)).join(", ");
}

function queryChildSessions(
  db: SqliteDatabaseLike,
  schema: SchemaTables,
  parentId: string,
): OpenCodeSessionRow[] {
  const cols = sessionSelectCols(schema);
  const order = schema.sessionCols.has("time_created")
    ? "ORDER BY time_created DESC"
    : "";
  const rows = db
    .prepare(
      `SELECT ${cols} FROM ${schema.sessionTable} WHERE parent_id = ? ${order}`,
    )
    .all(parentId);
  return rows
    .map(mapSessionRow)
    .filter((r): r is OpenCodeSessionRow => r !== null);
}

function querySessionById(
  db: SqliteDatabaseLike,
  schema: SchemaTables,
  sessionId: string,
): OpenCodeSessionRow | null {
  const cols = sessionSelectCols(schema);
  const row = db
    .prepare(`SELECT ${cols} FROM ${schema.sessionTable} WHERE id = ?`)
    .get(sessionId);
  return row ? mapSessionRow(row) : null;
}

function queryPartStats(
  db: SqliteDatabaseLike,
  schema: SchemaTables,
  sessionId: string,
): { stepCount: number; toolCallCount: number } {
  const msgExpr = schema.partCols.has("message_id")
    ? "COUNT(DISTINCT message_id)"
    : "COUNT(*)";
  const toolExpr = schema.partCols.has("type")
    ? "SUM(CASE WHEN type = 'tool' THEN 1 ELSE 0 END)"
    : "0";
  const row = db
    .prepare(
      `SELECT ${msgExpr} AS stepCount, ${toolExpr} AS toolCallCount FROM ${schema.partTable} WHERE session_id = ?`,
    )
    .get(sessionId);
  return {
    stepCount: Math.max(0, Math.round(asNum(row?.stepCount) ?? 0)),
    toolCallCount: Math.max(0, Math.round(asNum(row?.toolCallCount) ?? 0)),
  };
}

function summarizeOpenCodeToolInput(input: unknown): string {
  const rec = asRecord(input);
  if (!rec) return "";
  for (const key of ["path", "filePath", "command", "pattern", "query", "url", "id"]) {
    const val = asStr(rec[key]);
    if (val) return truncateChars(val, LIMITS.maxToolSummaryChars).value;
  }
  try {
    return truncateChars(JSON.stringify(rec), LIMITS.maxToolSummaryChars).value;
  } catch {
    return "";
  }
}

function parseSessionParts(
  db: SqliteDatabaseLike,
  schema: SchemaTables,
  sessionId: string,
  model: string | null,
): {
  steps: SubagentStep[];
  finalOutput: string | null;
  latestActivity: string | null;
  toolCallCount: number;
  truncated: boolean;
} {
  const orderParts: string[] = [];
  if (schema.partCols.has("time_created")) orderParts.push("time_created ASC");
  if (schema.partCols.has("ordinal")) orderParts.push("ordinal ASC");
  const orderClause =
    orderParts.length > 0 ? `ORDER BY ${orderParts.join(", ")}` : "";

  const partSelectCols = [
    "data",
    ...(schema.partCols.has("message_id") ? ["message_id"] : []),
    ...(schema.partCols.has("type") ? ["type"] : []),
    ...(schema.partCols.has("call_id") ? ["call_id"] : []),
    ...(schema.partCols.has("time_created") ? ["time_created"] : []),
    ...(schema.partCols.has("time_updated") ? ["time_updated"] : []),
  ].join(", ");

  const rows = db
    .prepare(
      `SELECT ${partSelectCols} FROM ${schema.partTable} WHERE session_id = ? ${orderClause}`,
    )
    .all(sessionId);

  const steps: SubagentStep[] = [];
  let finalOutput: string | null = null;
  let latestActivity: string | null = null;
  let toolCallCount = 0;
  let truncated = false;

  const byMessage = new Map<string, SubagentStep>();
  let messageOrder = 0;

  const getOrCreateStep = (msgId: string, ts: string | null): SubagentStep => {
    const existing = byMessage.get(msgId);
    if (existing) return existing;
    messageOrder += 1;
    const step: SubagentStep = {
      index: messageOrder,
      turnIndex: 1,
      timestamp: ts,
      status: "completed",
      model,
      thinking: null,
      text: null,
      toolCalls: [],
    };
    byMessage.set(msgId, step);
    steps.push(step);
    return step;
  };

  for (const row of rows) {
    const rawData = typeof row.data === "string" ? row.data : null;
    if (!rawData) continue;
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = asRecord(JSON.parse(rawData));
    } catch {
      continue;
    }
    if (!parsed) continue;

    const partType = asStr(row.type) ?? asStr(parsed.type) ?? "";
    const msgId = asStr(row.message_id) ?? `msg-${steps.length + 1}`;
    const ts = msToIso(row.time_created);
    const step = getOrCreateStep(msgId, ts);

    if (partType === "reasoning") {
      const text = asStr(parsed.text);
      if (!text) continue;
      const combined = step.thinking ? `${step.thinking}\n\n${text}` : text;
      const b = truncateText(combined, LIMITS.maxThinkingBytes);
      step.thinking = b.value;
      if (b.truncated) truncated = true;
      latestActivity = "Thinking…";
    } else if (partType === "text") {
      const text = asStr(parsed.text);
      if (!text) continue;
      const combined = step.text ? `${step.text}\n\n${text}` : text;
      const b = truncateText(combined, LIMITS.maxPromptOrOutputBytes);
      step.text = b.value;
      if (b.truncated) truncated = true;
      finalOutput = step.text;
      latestActivity = "Responding…";
    } else if (partType === "tool") {
      const name = asStr(parsed.name) ?? "tool";
      const state = asRecord(parsed.state);
      const rawStatus = (asStr(state?.status) ?? "completed").toLowerCase();
      const tcStatus: SubagentToolCallStatus =
        rawStatus === "running" || rawStatus === "pending"
          ? "running"
          : rawStatus === "error" || rawStatus === "failed"
            ? "failed"
            : "completed";
      const summary = summarizeOpenCodeToolInput(state?.input);
      const outRaw =
        asStr(state?.output) ??
        asStr(state?.error) ??
        (state?.output !== undefined && state?.output !== null
          ? JSON.stringify(state.output)
          : null);
      let outputPreview: string | null = null;
      if (outRaw) {
        const b = truncateText(outRaw, LIMITS.maxToolOutputBytes);
        outputPreview = b.value;
        if (b.truncated) truncated = true;
      }
      let durationMs: number | null = null;
      const created = asNum(row.time_created);
      const updated = asNum(row.time_updated);
      if (created !== null && updated !== null && updated >= created) {
        durationMs = Math.round(updated - created);
      }
      const tc: SubagentToolCall = {
        id: asStr(row.call_id) ?? asStr(parsed.id) ?? `tc-${toolCallCount + 1}`,
        name,
        summary,
        status: tcStatus,
        durationMs,
        outputPreview,
      };
      step.toolCalls.push(tc);
      if (tcStatus === "running") step.status = "running";
      toolCallCount += 1;
      latestActivity = summary ? `${name} ${summary}` : name;
    }
  }

  return { steps, finalOutput, latestActivity, toolCallCount, truncated };
}

function sessionStatus(row: OpenCodeSessionRow): SubagentStatus {
  if (row.time_busy !== null) {
    if (row.time_idle === null || row.time_busy > row.time_idle) {
      return "running";
    }
  }
  return "completed";
}

function buildLightweightSummary(
  db: SqliteDatabaseLike,
  schema: SchemaTables,
  row: OpenCodeSessionRow,
  parentId: string | null,
  depth: number,
  visited: Set<string>,
): SubagentSummary {
  const stats = queryPartStats(db, schema, row.id);
  const nextVisited = new Set(visited);
  nextVisited.add(row.id);

  const directChildren =
    depth < LIMITS.maxNestingDepth
      ? queryChildSessions(db, schema, row.id).filter(
          (c) => !nextVisited.has(c.id),
        )
      : [];

  const status = sessionStatus(row);
  const startedAt = msToIso(row.time_created);
  const finishedAt = status === "completed" ? msToIso(row.time_updated) : null;
  let durationMs: number | null = null;
  if (startedAt && finishedAt) {
    const diff = Date.parse(finishedAt) - Date.parse(startedAt);
    if (Number.isFinite(diff) && diff >= 0) durationMs = Math.round(diff);
  }

  const tokens: SubagentTokens | null =
    row.tokens_input !== null ||
    row.tokens_output !== null ||
    row.tokens_cache_read !== null
      ? {
          input:
            row.tokens_input !== null ? Math.max(0, Math.round(row.tokens_input)) : null,
          output:
            row.tokens_output !== null ? Math.max(0, Math.round(row.tokens_output)) : null,
          cacheRead:
            row.tokens_cache_read !== null
              ? Math.max(0, Math.round(row.tokens_cache_read))
              : null,
        }
      : null;

  return {
    id: row.id,
    parentId,
    source: "opencode",
    kind: "subagent",
    title: truncateChars(row.title ?? row.agent ?? "OpenCode subagent", 200).value,
    subagentType: row.agent,
    model: row.model,
    status,
    startedAt,
    finishedAt,
    durationMs,
    stepCount: stats.stepCount,
    toolCallCount: stats.toolCallCount,
    childCount: directChildren.length,
    runningChildCount: directChildren.filter((c) => sessionStatus(c) === "running")
      .length,
    latestActivity: status === "completed" ? "Completed" : "Running…",
    tokens,
  };
}

function isDescendantOf(
  db: SqliteDatabaseLike,
  schema: SchemaTables,
  rootSessionId: string,
  candidateId: string,
): { row: OpenCodeSessionRow; directParentId: string | null; depth: number } | null {
  const row = querySessionById(db, schema, candidateId);
  if (!row || !row.parent_id) return null;

  let curParent: string | null = row.parent_id;
  const visited = new Set<string>([candidateId]);
  let depth = 1;
  while (curParent && depth <= LIMITS.maxNestingDepth) {
    if (curParent === rootSessionId) {
      return {
        row,
        directParentId: depth === 1 ? null : row.parent_id,
        depth,
      };
    }
    if (visited.has(curParent)) return null;
    visited.add(curParent);
    const parentRow = querySessionById(db, schema, curParent);
    if (!parentRow) return null;
    curParent = parentRow.parent_id;
    depth += 1;
  }
  return null;
}

function openReadOnlyDb(
  Ctor: DatabaseSyncCtor,
  dbPath: string,
): SqliteDatabaseLike {
  const db = new Ctor(dbPath, { readOnly: true });
  try {
    db.exec?.("PRAGMA busy_timeout = 1000;");
  } catch {
    // ignore pragma error on read-only DB if unsupported
  }
  return db;
}

export async function listOpenCodeSubagents(
  providerThreadId: string,
  opts: OpenCodeAdapterOptions = {},
): Promise<OpenCodeListResult> {
  const dbPath = resolveOpenCodeDbPath(opts.dbPath);
  if (!dbPath || !existsSync(dbPath)) {
    return { summaries: [], truncated: false, watchPaths: [], warning: null };
  }
  const watchPaths = [dirname(dbPath)];
  const Ctor = await getDatabaseSyncCtor();
  if (!Ctor) {
    return {
      summaries: [],
      truncated: false,
      watchPaths,
      warning: "OpenCode adapter requires Node.js built-in node:sqlite.",
    };
  }

  let db: SqliteDatabaseLike | null = null;
  try {
    db = openReadOnlyDb(Ctor, dbPath);
    const schema = detectSchema(db);
    if (!schema) {
      return { summaries: [], truncated: false, watchPaths, warning: null };
    }
    const topRows = queryChildSessions(db, schema, providerThreadId);
    const rootVisited = new Set<string>([providerThreadId]);
    const topSummaries = topRows.map((row) =>
      buildLightweightSummary(db!, schema, row, null, 1, rootVisited),
    );
    const sorted = sortSubagents(topSummaries);
    const capped = capList(sorted, LIMITS.maxTopLevel, false);
    return {
      summaries: capped.items,
      truncated: capped.truncated,
      watchPaths,
      warning: null,
    };
  } catch (err) {
    return {
      summaries: [],
      truncated: false,
      watchPaths,
      warning: `Could not read OpenCode database: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

export async function getOpenCodeSubagentDetail(
  providerThreadId: string,
  subagentId: string,
  opts: OpenCodeAdapterOptions = {},
): Promise<OpenCodeDetailResult> {
  const dbPath = resolveOpenCodeDbPath(opts.dbPath);
  if (!dbPath || !existsSync(dbPath)) {
    return { detail: null, warning: null };
  }
  const Ctor = await getDatabaseSyncCtor();
  if (!Ctor) {
    return {
      detail: null,
      warning: "OpenCode adapter requires Node.js built-in node:sqlite.",
    };
  }

  let db: SqliteDatabaseLike | null = null;
  try {
    db = openReadOnlyDb(Ctor, dbPath);
    const schema = detectSchema(db);
    if (!schema) return { detail: null, warning: null };

    const match = isDescendantOf(db, schema, providerThreadId, subagentId);
    if (!match) return { detail: null, warning: null };

    const { row, directParentId, depth } = match;
    const parts = parseSessionParts(db, schema, row.id, row.model);
    const visited = new Set<string>([providerThreadId, row.id]);
    const directChildRows =
      depth < LIMITS.maxNestingDepth
        ? queryChildSessions(db, schema, row.id).filter((c) => !visited.has(c.id))
        : [];
    const childSummaries = directChildRows.map((childRow) =>
      buildLightweightSummary(db!, schema, childRow, row.id, depth + 1, visited),
    );

    const status = sessionStatus(row);
    const startedAt = msToIso(row.time_created);
    const finishedAt = status === "completed" ? msToIso(row.time_updated) : null;
    let durationMs: number | null = null;
    if (startedAt && finishedAt) {
      const diff = Date.parse(finishedAt) - Date.parse(startedAt);
      if (Number.isFinite(diff) && diff >= 0) durationMs = Math.round(diff);
    }

    const tokens: SubagentTokens | null =
      row.tokens_input !== null ||
      row.tokens_output !== null ||
      row.tokens_cache_read !== null
        ? {
            input:
              row.tokens_input !== null ? Math.max(0, Math.round(row.tokens_input)) : null,
            output:
              row.tokens_output !== null ? Math.max(0, Math.round(row.tokens_output)) : null,
            cacheRead:
              row.tokens_cache_read !== null
                ? Math.max(0, Math.round(row.tokens_cache_read))
                : null,
          }
        : null;

    const summary: SubagentSummary = {
      id: row.id,
      parentId: directParentId,
      source: "opencode",
      kind: "subagent",
      title: truncateChars(row.title ?? row.agent ?? "OpenCode subagent", 200).value,
      subagentType: row.agent,
      model: row.model,
      status,
      startedAt,
      finishedAt,
      durationMs,
      stepCount: parts.steps.length,
      toolCallCount: parts.toolCallCount,
      childCount: childSummaries.length,
      runningChildCount: childSummaries.filter((c) => c.status === "running").length,
      latestActivity:
        status === "completed"
          ? "Completed"
          : parts.latestActivity
            ? truncateChars(parts.latestActivity, 160).value
            : "Running…",
      tokens,
    };

    const cappedSteps = capList(parts.steps, LIMITS.maxSteps, true);
    const cappedChildren = capList(
      sortChildSubagents(childSummaries),
      LIMITS.maxChildren,
      false,
    );

    return {
      detail: {
        summary,
        prompt: null,
        finalOutput: parts.finalOutput,
        steps: cappedSteps.items,
        children: cappedChildren.items,
        truncated:
          parts.truncated || cappedSteps.truncated || cappedChildren.truncated,
      },
      warning: null,
    };
  } catch (err) {
    return {
      detail: null,
      warning: `Could not read OpenCode database: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}
