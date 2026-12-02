import { useCallback, useEffect, useRef, useState } from "react";
import {
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { ServerRpcContract } from "../../contract.js";
import type {
  SubagentDetailResult,
  SubagentsListResult,
} from "../types.js";

const WATCH_RENEW_INTERVAL_MS = 60_000;
const LIST_FRESH_MS = 1_500;

interface ListCacheEntry {
  data: SubagentsListResult | null;
  error: string | null;
  isLoading: boolean;
  fetchedAt: number;
  inflight: Promise<void> | null;
  listeners: Set<() => void>;
}

interface RpcStore {
  lists: Map<string, ListCacheEntry>;
}

const storesByRpc = new WeakMap<object, RpcStore>();

function getStore(rpc: object): RpcStore {
  let store = storesByRpc.get(rpc);
  if (!store) {
    store = { lists: new Map() };
    storesByRpc.set(rpc, store);
  }
  return store;
}

function getListEntry(store: RpcStore, threadId: string): ListCacheEntry {
  let entry = store.lists.get(threadId);
  if (!entry) {
    entry = {
      data: null,
      error: null,
      isLoading: false,
      fetchedAt: 0,
      inflight: null,
      listeners: new Set(),
    };
    store.lists.set(threadId, entry);
  }
  return entry;
}

function notifyEntry(entry: ListCacheEntry): void {
  for (const listener of entry.listeners) {
    listener();
  }
}

function triggerListFetch(
  rpc: ReturnType<typeof useRpc<ServerRpcContract>>,
  threadId: string,
  force: boolean,
): void {
  const store = getStore(rpc);
  const entry = getListEntry(store, threadId);
  if (entry.inflight) return;
  if (!force && entry.fetchedAt > 0 && Date.now() - entry.fetchedAt < LIST_FRESH_MS) {
    return;
  }

  entry.isLoading = entry.data === null;
  notifyEntry(entry);

  const run = (async () => {
    try {
      const res = await rpc.call("listSubagents", { threadId });
      entry.data = res;
      entry.error = null;
      entry.fetchedAt = Date.now();
    } catch (err) {
      entry.error = err instanceof Error ? err.message : String(err);
      entry.fetchedAt = Date.now();
    } finally {
      entry.isLoading = false;
      entry.inflight = null;
      notifyEntry(entry);
    }
  })();

  entry.inflight = run;
}

export interface SubagentsListState {
  data: SubagentsListResult | null;
  isLoading: boolean;
  error: string | null;
  refetch: () => void;
}

export function useSubagentsList(
  threadId: string,
  enabled = true,
): SubagentsListState {
  const rpc = useRpc<ServerRpcContract>();
  const [, bump] = useState(0);
  const connectionState = useRealtimeConnectionState();
  const seenConnectedRef = useRef(connectionState === "connected");
  const prevConnRef = useRef(connectionState);

  const store = getStore(rpc);
  const entry = enabled && threadId ? getListEntry(store, threadId) : null;

  useEffect(() => {
    if (!enabled || !threadId || !entry) return;
    const onChange = () => bump((n) => n + 1);
    entry.listeners.add(onChange);
    triggerListFetch(rpc, threadId, false);
    return () => {
      entry.listeners.delete(onChange);
    };
  }, [enabled, entry, rpc, threadId]);

  useRealtime("subagents-changed", (payload) => {
    if (!enabled || !threadId) return;
    if (
      typeof payload === "object" &&
      payload !== null &&
      (payload as { threadId?: unknown }).threadId === threadId
    ) {
      triggerListFetch(rpc, threadId, true);
    }
  });

  useEffect(() => {
    if (connectionState === "connected") {
      if (
        seenConnectedRef.current &&
        prevConnRef.current !== "connected" &&
        enabled &&
        threadId
      ) {
        triggerListFetch(rpc, threadId, true);
      }
      seenConnectedRef.current = true;
    }
    prevConnRef.current = connectionState;
  }, [connectionState, enabled, rpc, threadId]);

  const refetch = useCallback(() => {
    if (!enabled || !threadId) return;
    triggerListFetch(rpc, threadId, true);
  }, [enabled, rpc, threadId]);

  return {
    data: entry?.data ?? null,
    isLoading: entry ? entry.isLoading || (entry.fetchedAt === 0 && entry.data === null) : false,
    error: entry?.error ?? null,
    refetch,
  };
}

export interface SubagentDetailState {
  data: SubagentDetailResult | null;
  isLoading: boolean;
  error: string | null;
  refetch: () => void;
}

export function useSubagentDetail(
  threadId: string,
  subagentId: string | null,
  enabled = true,
): SubagentDetailState {
  const rpc = useRpc<ServerRpcContract>();
  const targetKey = enabled && threadId && subagentId ? `${threadId}\0${subagentId}` : null;
  const [state, setState] = useState<{
    key: string | null;
    data: SubagentDetailResult | null;
    error: string | null;
    isLoading: boolean;
  }>({ key: null, data: null, error: null, isLoading: false });
  const reqIdRef = useRef(0);
  const connectionState = useRealtimeConnectionState();
  const seenConnectedRef = useRef(connectionState === "connected");
  const prevConnRef = useRef(connectionState);

  const fetchDetail = useCallback(async () => {
    if (!targetKey || !threadId || !subagentId) return;
    const reqId = ++reqIdRef.current;
    setState((prev) =>
      prev.key === targetKey
        ? { ...prev, isLoading: prev.data === null }
        : { key: targetKey, data: null, error: null, isLoading: true },
    );
    try {
      const res = await rpc.call("getSubagentDetail", { threadId, subagentId });
      if (reqId !== reqIdRef.current) return;
      setState({ key: targetKey, data: res, error: null, isLoading: false });
    } catch (err) {
      if (reqId !== reqIdRef.current) return;
      setState((prev) => ({
        key: targetKey,
        data: prev.key === targetKey ? prev.data : null,
        error: err instanceof Error ? err.message : String(err),
        isLoading: false,
      }));
    }
  }, [rpc, subagentId, targetKey, threadId]);

  useEffect(() => {
    if (!targetKey) {
      setState({ key: null, data: null, error: null, isLoading: false });
      return;
    }
    void fetchDetail();
  }, [fetchDetail, targetKey]);

  useRealtime("subagents-changed", (payload) => {
    if (!targetKey) return;
    if (
      typeof payload === "object" &&
      payload !== null &&
      (payload as { threadId?: unknown }).threadId === threadId
    ) {
      void fetchDetail();
    }
  });

  useEffect(() => {
    if (connectionState === "connected") {
      if (
        seenConnectedRef.current &&
        prevConnRef.current !== "connected" &&
        targetKey
      ) {
        void fetchDetail();
      }
      seenConnectedRef.current = true;
    }
    prevConnRef.current = connectionState;
  }, [connectionState, fetchDetail, targetKey]);

  // Never leak prior thread/subagent data while switching keys
  const isCurrent = state.key === targetKey;
  return {
    data: isCurrent ? state.data : null,
    isLoading: targetKey !== null && (!isCurrent || state.isLoading),
    error: isCurrent ? state.error : null,
    refetch: () => {
      void fetchDetail();
    },
  };
}

let viewerSeq = 0;

export function useThreadWatchLease(threadId: string, active: boolean): void {
  const rpc = useRpc<ServerRpcContract>();
  const viewerIdRef = useRef<string | null>(null);
  if (viewerIdRef.current === null) {
    viewerSeq += 1;
    viewerIdRef.current = `viewer-${Date.now()}-${viewerSeq}`;
  }

  useEffect(() => {
    if (!active || !threadId) return;
    const viewerId = viewerIdRef.current!;
    let cancelled = false;
    const renew = () => {
      if (cancelled) return;
      void rpc
        .call("setThreadWatch", { threadId, active: true, viewerId })
        .catch(() => undefined);
    };
    renew();
    const timer = setInterval(renew, WATCH_RENEW_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
      void rpc
        .call("setThreadWatch", { threadId, active: false, viewerId })
        .catch(() => undefined);
    };
  }, [active, rpc, threadId]);
}
