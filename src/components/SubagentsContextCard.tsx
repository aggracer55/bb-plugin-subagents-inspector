import {
  experimental_ThreadContextCardRow as ThreadContextCardRow,
  experimental_useAppPanel,
  useSettings,
  type ExperimentalThreadContextCardProps,
} from "@get-bb/plugin-sdk/app";
import { SUBAGENTS_TAB_TARGET_REF, formatDuration } from "./format.js";
import { useSubagentsList } from "./useSubagents.js";

export function SubagentsContextCard({
  threadId,
}: ExperimentalThreadContextCardProps) {
  const { values } = useSettings();
  const enabled = values?.showInThreadContextCard !== false;
  const { data } = useSubagentsList(threadId, enabled);
  const panel = experimental_useAppPanel();

  if (!enabled) return null;
  const items = data?.subagents ?? [];
  if (items.length === 0) return null;

  return (
    <>
      {items.slice(0, 4).map((item) => {
        const trailing =
          item.status === "running"
            ? "Running"
            : formatDuration(item.durationMs, item.startedAt, item.status) ??
              "Done";
        return (
          <ThreadContextCardRow
            key={item.id}
            icon={item.kind === "workflow" ? "Workflow" : "Bot"}
            label={item.title}
            trailing={trailing}
            onClick={() => {
              panel.openTab({
                tab: SUBAGENTS_TAB_TARGET_REF,
                target: { subagentId: item.id },
              });
            }}
          />
        );
      })}
    </>
  );
}
