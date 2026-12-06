import { useEffect, useMemo, useState } from "react";
import {
  Markdown,
  experimental_Icon as BbIcon,
  experimental_copyToClipboard,
  experimental_useAppPanel,
  type ExperimentalThreadTabProps,
  type JsonValue,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import {
  SUBAGENTS_TAB_TARGET_REF,
  TASK_PROMPT_TAB_REF,
  parseTaskPromptTabParams,
} from "./format.js";
import { useSubagentDetail, useSubagentsList } from "./useSubagents.js";

export function makePromptFilename(
  title: string,
  section: "prompt" | "output" = "prompt",
): string {
  const slug = title
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  const suffix = section === "output" ? "output" : "prompt";
  return `${slug || "task"}-${suffix}.md`;
}

function downloadMarkdownFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export interface TaskPromptSectionProps {
  subagentId: string;
  title: string;
  prompt: string;
  open: boolean;
  onToggleOpen: () => void;
}

export function TaskPromptSection({
  subagentId,
  title,
  prompt,
  open,
  onToggleOpen,
}: TaskPromptSectionProps) {
  const panel = experimental_useAppPanel();
  const [viewMode, setViewMode] = useState<"preview" | "raw">("preview");

  useEffect(() => {
    setViewMode("preview");
  }, [prompt]);

  const filename = useMemo(() => makePromptFilename(title), [title]);

  const handleCopyPrompt = async () => {
    const ok = await experimental_copyToClipboard({ text: prompt });
    if (ok) toast.success("Copied task prompt to clipboard");
    else toast.error("Failed to copy task prompt");
  };

  const handleOpenTab = () => {
    panel?.openTab({
      tab: TASK_PROMPT_TAB_REF,
      params: { subagentId, title },
      title: filename,
    });
  };

  return (
    <div className="rounded-lg border border-border bg-card">
      <div className="flex items-center gap-1.5 px-3 py-2">
        <button
          type="button"
          onClick={onToggleOpen}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs font-medium text-muted-foreground hover:text-foreground"
        >
          <BbIcon name="FileText" className="size-3.5 shrink-0 opacity-80" />
          <span className="truncate">Task prompt</span>
        </button>

        {open && (
          <>
            <button
              type="button"
              onClick={() =>
                setViewMode((m) => (m === "preview" ? "raw" : "preview"))
              }
              title={
                viewMode === "preview"
                  ? "Show raw prompt text"
                  : "Show rendered Markdown"
              }
              className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <BbIcon
                name={viewMode === "preview" ? "Code" : "Eye"}
                className="size-3"
              />
              <span>{viewMode === "preview" ? "Raw" : "MD"}</span>
            </button>
            <button
              type="button"
              onClick={() => void handleCopyPrompt()}
              title="Copy task prompt"
              aria-label="Copy task prompt"
              className="inline-flex shrink-0 items-center rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <BbIcon name="Copy" className="size-3" />
            </button>
          </>
        )}

        <button
          type="button"
          onClick={handleOpenTab}
          title="Open Task prompt in new tab"
          aria-label="Open Task prompt in new tab"
          className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <span>.md</span>
          <BbIcon name="ArrowUpRight" className="size-3" />
        </button>

        <button
          type="button"
          onClick={onToggleOpen}
          aria-label={open ? "Collapse task prompt" : "Expand task prompt"}
          className="inline-flex shrink-0 items-center rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <BbIcon
            name={open ? "ChevronDown" : "ChevronRight"}
            className="size-3.5"
          />
        </button>
      </div>

      {open && (
        <div className="max-h-72 overflow-y-auto border-t border-border/60 px-3 py-2.5">
          {viewMode === "preview" ? (
            <div className="text-xs leading-relaxed text-foreground">
              <Markdown content={prompt} />
            </div>
          ) : (
            <pre className="font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-muted-foreground">
              {prompt}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

export function TaskPromptTab({
  threadId,
  params,
}: ExperimentalThreadTabProps & { params: JsonValue | null }) {
  const panel = experimental_useAppPanel();
  const parsed = useMemo(() => parseTaskPromptTabParams(params), [params]);

  // Fallback to first subagent when opened directly from the panel launcher without params
  const { data: listData } = useSubagentsList(threadId, !parsed);
  const subagentId = parsed?.subagentId ?? listData?.subagents[0]?.id ?? null;

  const {
    data: detailData,
    isLoading,
    error,
    refetch,
  } = useSubagentDetail(threadId, subagentId, Boolean(subagentId));

  const [viewMode, setViewMode] = useState<"preview" | "raw">("preview");

  useEffect(() => {
    setViewMode("preview");
  }, [threadId, subagentId]);

  const detail = detailData?.detail ?? null;
  const section: "prompt" | "output" = parsed?.section === "output" ? "output" : "prompt";
  const resolvedTitle =
    detail?.summary.title ||
    parsed?.title ||
    (section === "output" ? "Final output" : "Task prompt");
  const filename = useMemo(
    () => makePromptFilename(resolvedTitle, section),
    [resolvedTitle, section],
  );
  const content =
    section === "output" ? (detail?.finalOutput ?? null) : (detail?.prompt ?? null);
  const label = section === "output" ? "final output" : "task prompt";

  const handleCopyContent = async () => {
    if (!content) return;
    const ok = await experimental_copyToClipboard({ text: content });
    if (ok) toast.success(`Copied ${label} to clipboard`);
    else toast.error(`Failed to copy ${label}`);
  };

  const handleDownloadContent = () => {
    if (!content) return;
    try {
      downloadMarkdownFile(filename, content);
    } catch {
      toast.error("Failed to download Markdown file");
    }
  };

  const handleOpenSubagent = () => {
    if (!subagentId) return;
    panel?.openTab({
      tab: SUBAGENTS_TAB_TARGET_REF,
      target: { subagentId },
    });
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      {/* Compact file-preview style header */}
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <BbIcon
            name="FileText"
            className="size-3.5 shrink-0 text-muted-foreground"
          />
          <span
            className="truncate font-mono text-xs font-medium text-foreground"
            title={filename}
          >
            {filename}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {content && (
            <>
              <div
                role="group"
                aria-label="Prompt view mode"
                className="inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5 text-[11px]"
              >
                <button
                  type="button"
                  onClick={() => setViewMode("preview")}
                  aria-pressed={viewMode === "preview"}
                  className={cn(
                    "inline-flex items-center gap-1 rounded px-2 py-0.5 transition-colors",
                    viewMode === "preview"
                      ? "bg-background font-medium text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <BbIcon name="Eye" className="size-3" />
                  <span>Preview</span>
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode("raw")}
                  aria-pressed={viewMode === "raw"}
                  className={cn(
                    "inline-flex items-center gap-1 rounded px-2 py-0.5 transition-colors",
                    viewMode === "raw"
                      ? "bg-background font-medium text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <BbIcon name="Code" className="size-3" />
                  <span>Raw</span>
                </button>
              </div>

              <button
                type="button"
                onClick={() => void handleCopyContent()}
                title={`Copy ${label}`}
                aria-label={`Copy ${label}`}
                className="inline-flex items-center justify-center rounded-md border border-border p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <BbIcon name="Copy" className="size-3.5" />
              </button>

              <button
                type="button"
                onClick={handleDownloadContent}
                title="Download .md"
                aria-label="Download .md"
                className="inline-flex items-center justify-center rounded-md border border-border p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <BbIcon name="Download" className="size-3.5" />
              </button>
            </>
          )}

          {subagentId && (
            <button
              type="button"
              onClick={handleOpenSubagent}
              title={`Back to ${resolvedTitle}`}
              aria-label={`Back to ${resolvedTitle}`}
              className="inline-flex items-center justify-center rounded-md border border-border p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <BbIcon name="Bot" className="size-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Full-height scrollable document body */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {error && !detail && (
          <div className="flex flex-col items-center justify-center gap-2 py-8 text-center text-xs text-muted-foreground">
            <BbIcon name="AlertCircle" className="size-4 text-destructive" />
            <p>Could not load {label}: {error}</p>
            <button
              type="button"
              onClick={refetch}
              className="rounded-md border border-border bg-secondary px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent"
            >
              Retry
            </button>
          </div>
        )}

        {isLoading && !detail && (
          <div className="py-8 text-center text-xs text-muted-foreground">
            Loading {label}…
          </div>
        )}

        {!isLoading && !error && !content && (
          <div className="py-8 text-center text-xs text-muted-foreground">
            No {label} available for this subagent.
          </div>
        )}

        {content &&
          (viewMode === "preview" ? (
            <div className="text-xs leading-relaxed text-foreground">
              <Markdown content={content} />
            </div>
          ) : (
            <pre className="font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground">
              {content}
            </pre>
          ))}
      </div>
    </div>
  );
}
