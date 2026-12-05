import { useEffect, useSyncExternalStore } from "react";
import type { LaunchNetworkJob } from "../../shared/types";
import { api, invalidateAudit, invalidateNotifications } from "../lib/api";
import { resourceCache } from "../lib/resource-cache";
import { matchesUpdate } from "../../shared/resource-update";
let jobs: LaunchNetworkJob[] = [];
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const useOperationJobs = () =>
  useSyncExternalStore(subscribe, () => jobs);

/** Progress reads are local; AWS polling is restricted to pending operations on the server. */
export function useResourceUpdates(enabled: boolean, demo: boolean) {
  useEffect(() => {
    jobs = [];
    for (const listener of listeners) listener();
    if (!enabled) return;
    let live = true,
      busy = false,
      requested = false;
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    let seen: Record<string, string> = {};
    try {
      const saved = JSON.parse(
        sessionStorage.getItem("panel:operation-status") || "{}",
      );
      if (saved && typeof saved === "object" && !Array.isArray(saved))
        seen = saved;
    } catch {}
    async function load() {
      if (!live) return;
      clearTimeout(timer);
      if (busy) {
        requested = true;
        return;
      }
      if (document.hidden) {
        timer = setTimeout(load, 30000);
        return;
      }
      busy = true;
      try {
        const result = await api<{ items: LaunchNetworkJob[] }>(
          "/launch/network",
          undefined,
          undefined,
          { signal: controller.signal },
        );
        if (!live) return;
        jobs = result.items;
        for (const listener of listeners) listener();
        for (const job of jobs) {
          const progress = JSON.stringify([
            job.status,
            job.instances.map((item) => [item.name, item.stage, item.detail]),
          ]);
          if (seen[job.id] !== progress) {
            const update = {
              accountId: job.accountId,
              region: job.region,
              resources: job.resources || ["instances", "static-ips", "ports"],
            };
            resourceCache.invalidate((path) => matchesUpdate(path, update));
            window.dispatchEvent(
              new CustomEvent("panel:resources-updated", { detail: update }),
            );
          }
          seen[job.id] = progress;
        }
        seen = Object.fromEntries(jobs.map((job) => [job.id, seen[job.id]]));
        try {
          sessionStorage.setItem(
            "panel:operation-status",
            JSON.stringify(seen),
          );
        } catch {}
      } catch {
        /* Reconnect without removing visible progress. */
      } finally {
        busy = false;
      }
      if (live) {
        timer = setTimeout(
          load,
          requested
            ? 0
            : jobs.some((job) => job.status === "pending")
              ? 5000
              : 30000,
        );
        requested = false;
      }
    }
    const changed = () => {
      void load();
    };
    const visible = () => {
      if (!document.hidden) {
        invalidateAudit();
        invalidateNotifications();
        revalidateSnapshots();
        void load();
      }
    };
    const events = demo ? undefined : new EventSource("/api/events");
    let streaming = false;
    let connected = false;
    let lastEventAt = 0;
    const snapshotChanges = new Map<
      string,
      { accountId: string; region: string; resources: string[] }
    >();
    let snapshotTimer: ReturnType<typeof setTimeout> | undefined;
    const snapshotsUpdated = () => {
      snapshotTimer = undefined;
      if (!live) return;
      for (const update of snapshotChanges.values()) {
        resourceCache.invalidate((path) => matchesUpdate(path, update));
        window.dispatchEvent(
          new CustomEvent("panel:resources-updated", { detail: update }),
        );
      }
      snapshotChanges.clear();
    };
    const snapshotChanged = (key: string) => {
      const [path, search] = key.split("?");
      const q = new URLSearchParams(search);
      const accountId = q.get("accountId") || "all",
        region = q.get("region") || "all";
      const scope = accountId + ":" + region;
      const change = snapshotChanges.get(scope) || {
        accountId,
        region,
        resources: [],
      };
      if (!change.resources.includes(path.slice(1)))
        change.resources.push(path.slice(1));
      snapshotChanges.set(scope, change);
      snapshotTimer ||= setTimeout(snapshotsUpdated, 100);
    };
    const revalidateSnapshots = () => {
      for (const prefix of [
        "/instances?",
        "/regions?",
        "/bundles?",
        "/catalog?",
        "/traffic?",
        "/static-ips?",
        "/ports?",
      ])
        for (const [key] of resourceCache.matching(prefix, true))
          snapshotChanged(key);
    };
    if (events) {
      events.onmessage = ({ data }) => {
        streaming = true;
        lastEventAt = Date.now();
        if (data === "ready") {
          if (connected) {
            invalidateAudit();
            invalidateNotifications();
            revalidateSnapshots();
            void load();
          }
          connected = true;
        }
        if (data === "audit") invalidateAudit();
        if (data === "notifications") invalidateNotifications();
        if (data === "operations") void load();
        if (data.startsWith("snapshot:"))
          snapshotChanged(decodeURIComponent(data.slice(9)));
      };
      events.onerror = () => {
        streaming = false;
      };
    }
    const fallback = setInterval(() => {
      if (
        !demo &&
        (!streaming || Date.now() - lastEventAt > 45000) &&
        !document.hidden
      ) {
        invalidateAudit();
        invalidateNotifications();
        revalidateSnapshots();
      }
    }, 30000);
    window.addEventListener("panel:mutation", changed);
    document.addEventListener("visibilitychange", visible);
    void load();
    return () => {
      live = false;
      controller.abort();
      clearTimeout(timer);
      clearInterval(fallback);
      clearTimeout(snapshotTimer);
      events?.close();
      window.removeEventListener("panel:mutation", changed);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [enabled, demo]);
}
