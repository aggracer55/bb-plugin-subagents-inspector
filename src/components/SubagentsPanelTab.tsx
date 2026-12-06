import { useEffect, useMemo, useState } from "react";
import {
  Markdown,
  experimental_Icon as BbIcon,
  experimental_copyToClipboard,
  experimental_useAppPanel,
  experimental_useFixedTabTarget,
  experimental_useTabVisible,
  useSettings,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import type {
  SubagentStep,
  SubagentSummary,
  SubagentToolCall,
} from "../types.js";
import {
  TASK_PROMPT_TAB_REF,
  formatCompactCount,
  formatDuration,
  formatSourceLabel,
  formatStatusLabel,
  validateSubagentTabTarget,
  type SubagentTabTarget,
} from "./format.js";
import {
  useSubagentDetail,
  useSubagentsList,
  useThreadWatchLease,
} from "./useSubagents.js";
import {
  TaskPromptSection,
  makePromptFilename,
} from "./TaskPromptViewer.js";

const SUBAGENTS_FIXED_TAB_REF = {
  id: "subagents",
  context: { kind: "thread" as const },
  availability: "fixed" as const,
  experimental_target: { validate: validateSubagentTabTarget },
};

function StatusDot({
  status,
  className,
}: {
  status: SubagentSummary["status"];
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-block size-2 shrink-0 rounded-full",
        status === "running" && "animate-pulse bg-primary",
        status === "completed" && "bg-muted-foreground/60",
        status === "failed" && "bg-destructive",
        status === "unknown" && "bg-muted-foreground/40",
        className,
      )}
      aria-label={formatStatusLabel(status)}
    />
  );
}

function ToolCallRow({ toolCall }: { toolCall: SubagentToolCall }) {
  const [open, setOpen] = useState(false);
  const duration = formatDuration(toolCall.durationMs);
  const hasOutput =
    toolCall.outputPreview !== null && toolCall.outputPreview.trim() !== "";

  return (
    <div className="rounded-md border border-border/70 bg-secondary/40 text-xs">
      <button
        type="button"
        disabled={!hasOutput}
        onClick={() => hasOutput && setOpen((v) => !v)}
        className={cn(
          "flex w-full items-center gap-2 px-2.5 py-1.5 text-left font-mono",
          hasOutput && "cursor-pointer hover:bg-accent/60",
        )}
      >
        <span
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            toolCall.status === "running" && "animate-pulse bg-primary",
            toolCall.status === "completed" && "bg-muted-foreground/60",
            toolCall.status === "failed" && "bg-destructive",
          )}
        />
        <span className="shrink-0 font-medium text-foreground">
          {toolCall.name}
        </span>
        {toolCall.summary ? (
          <span className="min-w-0 flex-1 truncate text-muted-foreground">
            {toolCall.summary}
          </span>
        ) : (
          <span className="flex-1" />
        )}
        {duration && (
          <span className="shrink-0 text-[11px] text-muted-foreground">
            {duration}
          </span>
        )}
        {hasOutput && (
          <BbIcon
            name={open ? "ChevronDown" : "ChevronRight"}
            className="size-3.5 shrink-0 text-muted-foreground"
          />
        )}
      </button>
      {open && hasOutput && (
        <pre className="max-h-48 overflow-auto border-t border-border/60 bg-background/60 px-2.5 py-2 font-mono text-[11px] whitespace-pre-wrap break-words text-muted-foreground">
          {toolCall.outputPreview}
        </pre>
      )}
    </div>
  );
}

function StepCard({
  step,
  showTurnDivider,
  thinkingExpanded,
  onToggleThinking,
}: {
  step: SubagentStep;
  showTurnDivider: boolean;
  thinkingExpanded: boolean;
  onToggleThinking: () => void;
}) {
  return (
    <div className="space-y-2">
      {showTurnDivider && (
        <div className="flex items-center gap-2 py-1 text-[11px] font-medium text-muted-foreground">
          <div className="h-px flex-1 bg-border" />
          <span>Turn {step.turnIndex}</span>
          <div className="h-px flex-1 bg-border" />
        </div>
      )}

      {step.thinking && (
        <div className="rounded-r-md border-l-2 border-primary/50 bg-muted/40">
          <button
            type="button"
            onClick={onToggleThinking}
            className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            <span className="inline-flex items-center gap-1.5">
              <BbIcon name="Brain" className="size-3.5" />
              <span>Thinking</span>
              <span className="font-normal opacity-70">· Step {step.index}</span>
            </span>
            <BbIcon
              name={thinkingExpanded ? "ChevronDown" : "ChevronRight"}
              className="size-3.5"
            />
          </button>
          {thinkingExpanded && (
            <div className="px-2.5 pb-2.5 text-xs leading-relaxed whitespace-pre-wrap break-words text-muted-foreground">
              {step.thinking}
            </div>
          )}
        </div>
      )}

      {step.toolCalls.length > 0 && (
        <div className="space-y-1.5">
          {step.toolCalls.map((tc) => (
            <ToolCallRow key={tc.id} toolCall={tc} />
          ))}
        </div>
      )}

      {step.text && (
        <div className="text-xs leading-relaxed text-foreground">
          <Markdown content={step.text} />
        </div>
      )}
    </div>
  );
}

interface BreadcrumbEntry {
  id: string;
  title: string;
}

export function SubagentsPanelTab({ threadId }: { threadId: string }) {
  const panel = experimental_useAppPanel();
  const isTabVisible = experimental_useTabVisible();
  const targetState = experimental_useFixedTabTarget<SubagentTabTarget>(
    SUBAGENTS_FIXED_TAB_REF,
  );
  const { values } = useSettings();
  const autoExpandMode =
    values?.autoExpandThinking === "all" ||
    values?.autoExpandThinking === "latest"
      ? values.autoExpandThinking
      : "none";

  const {
    data: listData,
    isLoading: isListLoading,
    error: listError,
    refetch: refetchList,
  } = useSubagentsList(threadId, true);

  const subagents = listData?.subagents ?? [];
  const hasRunning = subagents.some(
    (s) => s.status === "running" || s.runningChildCount > 0,
  );

  // Maintain native host file watch only while tab is visible
  useThreadWatchLease(threadId, isTabVisible);

  const [selectedTopId, setSelectedTopId] = useState<string | null>(null);
  const [drillStack, setDrillStack] = useState<BreadcrumbEntry[]>([]);
  const [promptOpen, setPromptOpen] = useState(false);
  const [workersOpen, setWorkersOpen] = useState(true);
  const [workerFilter, setWorkerFilter] = useState("");
  const [thinkingOverrides, setThinkingOverrides] = useState<
    Record<number, boolean>
  >({});
  const [forceAllThoughts, setForceAllThoughts] = useState<boolean | null>(null);

  // Reset navigation and local UI disclosures when thread changes
  useEffect(() => {
    setSelectedTopId(null);
    setDrillStack([]);
    setPromptOpen(false);
    setWorkersOpen(true);
    setWorkerFilter("");
    setThinkingOverrides({});
    setForceAllThoughts(null);
  }, [threadId]);

  // Apply external target from Info tab / Context Card click and clear once consumed
  useEffect(() => {
    const targetId = targetState?.target?.subagentId;
    if (!targetId) return;
    setSelectedTopId(targetId);
    setDrillStack([]);
    setPromptOpen(false);
    setThinkingOverrides({});
    setForceAllThoughts(null);
    targetState.clear();
  }, [targetState?.sequence, targetState?.target?.subagentId]);

  // Default to first top-level item (already sorted running-first, newest-first)
  const effectiveTopId = useMemo(() => {
    if (selectedTopId && subagents.some((s) => s.id === selectedTopId)) {
      return selectedTopId;
    }
    return subagents[0]?.id ?? null;
  }, [selectedTopId, subagents]);

  const activeSubagentId =
    drillStack.length > 0
      ? drillStack[drillStack.length - 1]!.id
      : effectiveTopId;

  const {
    data: detailData,
    isLoading: isDetailLoading,
    error: detailError,
    refetch: refetchDetail,
  } = useSubagentDetail(threadId, activeSubagentId, Boolean(activeSubagentId));

  const detail = detailData?.detail ?? null;
  const warning = detailData?.hostWarning ?? listData?.hostWarning ?? null;

  const latestThinkingIndex = useMemo(() => {
    if (!detail) return -1;
    for (let i = detail.steps.length - 1; i >= 0; i--) {
      if (detail.steps[i]!.thinking) return detail.steps[i]!.index;
    }
    return -1;
  }, [detail]);

  const isStepThinkingOpen = (stepIndex: number): boolean => {
    if (stepIndex in thinkingOverrides) return thinkingOverrides[stepIndex]!;
    if (forceAllThoughts !== null) return forceAllThoughts;
    if (autoExpandMode === "all") return true;
    if (autoExpandMode === "none") return false;
    return stepIndex === latestThinkingIndex;
  };

  const filteredChildren = useMemo(() => {
    if (!detail) return [];
    const q = workerFilter.trim().toLowerCase();
    if (!q) return detail.children;
    return detail.children.filter(
      (c) =>
        c.title.toLowerCase().includes(q) ||
        (c.subagentType?.toLowerCase().includes(q) ?? false) ||
        c.status.toLowerCase().includes(q),
    );
  }, [detail, workerFilter]);

  const parentBreadcrumb =
    drillStack.length > 1
      ? drillStack[drillStack.length - 2]!
      : drillStack.length === 1
        ? {
            id: effectiveTopId ?? "",
            title:
              subagents.find((s) => s.id === effectiveTopId)?.title ?? "Parent",
          }
        : null;

  const handleSelectTop = (id: string) => {
    setSelectedTopId(id);
    setDrillStack([]);
    setWorkerFilter("");
    setPromptOpen(false);
    setThinkingOverrides({});
    setForceAllThoughts(null);
  };

  const handleDrillInto = (child: SubagentSummary) => {
    setDrillStack((prev) => [...prev, { id: child.id, title: child.title }]);
    setWorkerFilter("");
    setPromptOpen(false);
    setThinkingOverrides({});
    setForceAllThoughts(null);
  };

  const handleBack = () => {
    setDrillStack((prev) => prev.slice(0, -1));
    setWorkerFilter("");
    setThinkingOverrides({});
    setForceAllThoughts(null);
  };

  const handleCopyOutput = async (text: string) => {
    const ok = await experimental_copyToClipboard({ text });
    if (ok) toast.success("Copied output to clipboard");
    else toast.error("Failed to copy output");
  };

  if (listError && subagents.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
        <BbIcon name="AlertCircle" className="size-5 text-destructive" />
        <p>Could not load subagents: {listError}</p>
        <button
          type="button"
          onClick={refetchList}
          className="rounded-md border border-border bg-secondary px-3 py-1.5 text-xs font-medium text-foreground hover:bg-accent"
        >
          Retry
        </button>
      </div>
    );
  }

  if (isListLoading && subagents.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-xs text-muted-foreground">
        Loading subagents…
      </div>
    );
  }

  if (subagents.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
        <BbIcon name="Bot" className="size-5 opacity-60" />
        <p>No subagents detected in this thread yet.</p>
      </div>
    );
  }

  const thinkingCount =
    detail?.steps.filter((s) => s.thinking !== null).length ?? 0;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      {/* Top switcher pills */}
      <div className="flex items-center gap-1.5 overflow-x-auto border-b border-border px-3 py-2">
        {subagents.map((item) => {
          const isSelected = item.id === effectiveTopId;
          const dur = formatDuration(
            item.durationMs,
            item.startedAt,
            item.status,
          );
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => handleSelectTop(item.id)}
              className={cn(
                "inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors",
                isSelected
                  ? "border-primary/60 bg-secondary font-medium text-foreground"
                  : "border-border/70 bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
            >
              <StatusDot status={item.status} />
              <span className="max-w-[160px] truncate">{item.title}</span>
              {item.childCount > 0 && (
                <span className="rounded bg-muted px-1 text-[10px] text-muted-foreground">
                  {item.childCount}
                </span>
              )}
              {dur && (
                <span className="text-[10px] text-muted-foreground">{dur}</span>
              )}
            </button>
          );
        })}
        <button
          type="button"
          onClick={() => {
            refetchList();
            refetchDetail();
          }}
          title="Refresh subagents"
          aria-label="Refresh subagents"
          className="ml-auto inline-flex shrink-0 items-center justify-center rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <BbIcon
            name="RotateCcw"
            className={cn("size-3.5", hasRunning && "animate-spin")}
          />
        </button>
      </div>

      {/* Non-fatal host warning banner */}
      {warning && (
        <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/50 px-3 py-1.5 text-[11px] text-muted-foreground">
          <span className="truncate">{warning}</span>
          <button
            type="button"
            onClick={() => {
              refetchList();
              refetchDetail();
            }}
            className="shrink-0 font-medium text-foreground underline"
          >
            Retry
          </button>
        </div>
      )}

      {/* Drill-down breadcrumb */}
      {parentBreadcrumb && (
        <div className="flex items-center gap-2 border-b border-border bg-muted/30 px-3 py-1.5 text-xs">
          <button
            type="button"
            onClick={handleBack}
            aria-label={`Back to ${parentBreadcrumb.title}`}
            className="inline-flex items-center gap-1 font-medium text-foreground hover:underline"
          >
            <BbIcon name="ArrowLeft" className="size-3.5" />
            <span>Back to {parentBreadcrumb.title}</span>
          </button>
          <span className="text-muted-foreground">/</span>
          <span className="truncate text-muted-foreground">
            {drillStack[drillStack.length - 1]!.title}
          </span>
        </div>
      )}

      {/* Main scrollable detail body */}
      <div className="flex-1 space-y-4 overflow-y-auto p-3">
        {detailError && (
          <div className="flex items-center justify-between rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            <span>{detailError}</span>
            <button
              type="button"
              onClick={refetchDetail}
              className="font-medium underline"
            >
              Retry
            </button>
          </div>
        )}

        {isDetailLoading && !detail && (
          <div className="py-8 text-center text-xs text-muted-foreground">
            Loading subagent details…
          </div>
        )}

        {detail && (
          <>
            {/* Metadata bar */}
            <div className="space-y-2 rounded-lg border border-border bg-card p-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <StatusDot status={detail.summary.status} />
                    <h3 className="truncate text-sm font-semibold text-foreground">
                      {detail.summary.title}
                    </h3>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
                    <span>{formatStatusLabel(detail.summary.status)}</span>
                    <span>·</span>
                    <span>{formatSourceLabel(detail.summary.source)}</span>
                    {detail.summary.subagentType && (
                      <>
                        <span>·</span>
                        <span>{detail.summary.subagentType}</span>
                      </>
                    )}
                    {detail.summary.model && (
                      <>
                        <span>·</span>
                        <span className="font-mono">{detail.summary.model}</span>
                      </>
                    )}
                  </div>
                </div>
                {thinkingCount > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      const next = forceAllThoughts !== true;
                      setForceAllThoughts(next);
                      setThinkingOverrides({});
                    }}
                    className="shrink-0 rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    {forceAllThoughts === true
                      ? "Collapse thoughts"
                      : "Expand thoughts"}
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border/60 pt-2 text-[11px] text-muted-foreground">
                <span>
                  {detail.summary.stepCount}{" "}
                  {detail.summary.stepCount === 1 ? "step" : "steps"}
                </span>
                {detail.summary.toolCallCount > 0 && (
                  <span>
                    {detail.summary.toolCallCount}{" "}
                    {detail.summary.toolCallCount === 1 ? "tool" : "tools"}
                  </span>
                )}
                {formatDuration(
                  detail.summary.durationMs,
                  detail.summary.startedAt,
                  detail.summary.status,
                ) && (
                  <span>
                    {formatDuration(
                      detail.summary.durationMs,
                      detail.summary.startedAt,
                      detail.summary.status,
                    )}
                  </span>
                )}
                {detail.summary.tokens && (() => {
                  const tokenParts = [
                    detail.summary.tokens.input !== null
                      ? `${formatCompactCount(detail.summary.tokens.input)} in`
                      : null,
                    detail.summary.tokens.output !== null
                      ? `${formatCompactCount(detail.summary.tokens.output)} out`
                      : null,
                    detail.summary.tokens.cacheRead !== null &&
                    detail.summary.tokens.cacheRead > 0
                      ? `${formatCompactCount(detail.summary.tokens.cacheRead)} cache`
                      : null,
                  ].filter((p): p is string => p !== null);
                  return tokenParts.length > 0 ? (
                    <span>{tokenParts.join(" · ")}</span>
                  ) : null;
                })()}
                {detail.truncated && (
                  <span className="text-muted-foreground/80">(truncated)</span>
                )}
              </div>
            </div>

            {/* Collapsible task prompt with Markdown rendering & open-in-tab action */}
            {detail.prompt && (
              <TaskPromptSection
                subagentId={detail.summary.id}
                title={detail.summary.title}
                prompt={detail.prompt}
                open={promptOpen}
                onToggleOpen={() => setPromptOpen((v) => !v)}
              />
            )}

            {/* Workers / nested subagents drill-down list */}
            {detail.children.length > 0 && (
              <div className="rounded-lg border border-border bg-card">
                <button
                  type="button"
                  onClick={() => setWorkersOpen((v) => !v)}
                  className="flex w-full items-center justify-between px-3 py-2 text-left text-xs font-medium text-foreground"
                >
                  <span>
                    {detail.summary.kind === "workflow"
                      ? `Workers (${detail.children.length})`
                      : `Nested subagents (${detail.children.length})`}
                  </span>
                  <BbIcon
                    name={workersOpen ? "ChevronDown" : "ChevronRight"}
                    className="size-3.5 text-muted-foreground"
                  />
                </button>
                {workersOpen && (
                  <div className="space-y-1.5 border-t border-border/60 p-2">
                    {detail.children.length > 6 && (
                      <input
                        type="text"
                        value={workerFilter}
                        onChange={(e) => setWorkerFilter(e.target.value)}
                        placeholder="Filter workers…"
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
                      />
                    )}
                    <div className="max-h-56 space-y-1 overflow-y-auto">
                      {filteredChildren.map((child) => (
                        <button
                          key={child.id}
                          type="button"
                          onClick={() => handleDrillInto(child)}
                          className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent"
                        >
                          <StatusDot status={child.status} />
                          <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                            {child.title}
                          </span>
                          {child.subagentType && (
                            <span className="shrink-0 text-[11px] text-muted-foreground">
                              {child.subagentType}
                            </span>
                          )}
                          <BbIcon
                            name="ChevronRight"
                            className="size-3.5 shrink-0 text-muted-foreground"
                          />
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Step timeline */}
            {detail.steps.length > 0 && (
              <div className="space-y-3">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  Activity
                </div>
                {detail.steps.map((step, idx) => {
                  const prevTurn =
                    idx > 0 ? detail.steps[idx - 1]!.turnIndex : step.turnIndex;
                  const showTurnDivider =
                    idx > 0 && step.turnIndex !== prevTurn;
                  return (
                    <StepCard
                      key={`${step.turnIndex}-${step.index}`}
                      step={step}
                      showTurnDivider={showTurnDivider}
                      thinkingExpanded={isStepThinkingOpen(step.index)}
                      onToggleThinking={() =>
                        setThinkingOverrides((prev) => ({
                          ...prev,
                          [step.index]: !isStepThinkingOpen(step.index),
                        }))
                      }
                    />
                  );
                })}
              </div>
            )}

            {/* Final output */}
            {detail.finalOutput && (
              <div className="rounded-lg border border-border bg-card">
                <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-2">
                  <span className="text-xs font-semibold text-foreground">
                    Final output
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() =>
                        panel?.openTab({
                          tab: TASK_PROMPT_TAB_REF,
                          params: {
                            subagentId: detail.summary.id,
                            title: detail.summary.title,
                            section: "output",
                          },
                          title: makePromptFilename(
                            detail.summary.title,
                            "output",
                          ),
                        })
                      }
                      title="Open Final output in new tab"
                      aria-label="Open Final output in new tab"
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      <span>.md</span>
                      <BbIcon name="ArrowUpRight" className="size-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleCopyOutput(detail.finalOutput!)}
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      <BbIcon name="Copy" className="size-3" />
                      <span>Copy</span>
                    </button>
                  </div>
                </div>
                <div className="p-3 text-xs leading-relaxed">
                  <Markdown content={detail.finalOutput} />
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
