import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Catalog, Instance, TrafficData } from "../../shared/types";
import { api } from "../lib/api";
import { resourceCache } from "../lib/resource-cache";
import { requestPool } from "../lib/resource-scan";
import { AUTO_REFRESH_MS, refreshPath } from "../../shared/refresh-policy";
import { useAutoRefresh } from "./useAutoRefresh";
import { matchesUpdate } from "../../shared/resource-update";
import {
  instanceBundle,
  instanceKey,
  monthlyTrafficPath,
  pricePath,
} from "../lib/instance-usage";

export type InstanceUsage = {
  price?: number | null;
  allowance?: number | null;
  traffic?: number | null;
  inbound?: number | null;
  outbound?: number | null;
  priceError?: string;
  trafficError?: string;
  trafficAt?: string;
  trafficPeriod?: string;
};
const schedule = requestPool(4);

/** Enrich visible resources independently; scans never wait for metrics or prices. */
export function useInstanceUsage(instances: Instance[]) {
  const [values, setValues] = useState<Record<string, InstanceUsage>>({});
  const [revision, revise] = useState({ version: 0, manual: false });
  const { version } = revision;
  const refresh = useCallback(
    () => revise((r) => ({ version: r.version + 1, manual: true })),
    [],
  );
  const previousVersion = useRef(version);
  const rowsKey = JSON.stringify(
    instances.map((i) => [i.accountId, i.region, i.id, i.instanceType]),
  );
  const offset = -new Date().getTimezoneOffset();
  const month = new Date().getFullYear() + ":" + new Date().getMonth();
  const paths = useMemo(
    () =>
      new Set(
        instances.flatMap((i) => [pricePath(i), monthlyTrafficPath(i, offset)]),
      ),
    // rowsKey captures all fields that derive pricePath and monthlyTrafficPath.
    [rowsKey, offset],
  );

  // Drop usage entries for instances that are no longer in the active scope.
  useEffect(() => {
    const activeKeys = new Set(instances.map(instanceKey));
    setValues((current) => {
      let pruned = false;
      for (const key of Object.keys(current)) {
        if (!activeKeys.has(key)) {
          pruned = true;
          break;
        }
      }
      if (!pruned) return current;
      const next: Record<string, InstanceUsage> = {};
      for (const key of activeKeys) {
        if (current[key]) next[key] = current[key];
      }
      return next;
    });
  }, [rowsKey]);

  useEffect(() => {
    const updated = (event: Event) => {
      for (const path of paths) {
        if (matchesUpdate(path, (event as CustomEvent).detail)) {
          revise((r) => ({ version: r.version + 1, manual: false }));
          break;
        }
      }
    };
    window.addEventListener("panel:resources-updated", updated);
    return () => window.removeEventListener("panel:resources-updated", updated);
  }, [paths]);

  useAutoRefresh(
    () => revise((r) => ({ version: r.version + 1, manual: false })),
    resourceCache.nextExpiry((key) => paths.has(key)),
  );

  useEffect(() => {
    let active = true;
    const force = revision.manual && previousVersion.current !== version;
    previousVersion.current = version;
    const pending = new Map<string, InstanceUsage>();
    let frame: number | null = null;
    const flush = () => {
      frame = null;
      if (!active || !pending.size) return;
      const batch = Array.from(pending.entries());
      pending.clear();
      setValues((current) => {
        const next = { ...current };
        for (const [key, value] of batch) {
          next[key] = { ...next[key], ...value };
        }
        return next;
      });
    };
    const publish = (key: string, value: InstanceUsage) => {
      if (!active) return;
      pending.set(key, { ...pending.get(key), ...value });
      if (frame === null) {
        frame = requestAnimationFrame(flush);
      }
    };

    const catalogs = new Map<string, Promise<Pick<Catalog, "types">>>();
    for (const i of instances) {
      const key = instanceKey(i);
      const catalogPath = pricePath(i);
      // Price reads share the lightweight regional bundle snapshot.
      if (!catalogs.has(catalogPath))
        catalogs.set(
          catalogPath,
          resourceCache.load(
            catalogPath,
            () =>
              schedule(() =>
                api<Pick<Catalog, "types">>(refreshPath(catalogPath, force)),
              ),
            force,
            AUTO_REFRESH_MS,
          ),
        );
      void catalogs
        .get(catalogPath)!
        .then((catalog) => {
          const bundle = instanceBundle(catalog, i);
          publish(key, {
            price: bundle?.price ?? null,
            allowance:
              bundle?.transfer && bundle.transfer > 0
                ? bundle.transfer * 1024 ** 3
                : null,
            priceError: undefined,
          });
        })
        .catch((error: Error) =>
          publish(key, {
            priceError: error.message,
          }),
        );
      const path = monthlyTrafficPath(i, offset);
      void resourceCache
        .load(
          path,
          () => schedule(() => api<TrafficData>(refreshPath(path, force))),
          force,
          AUTO_REFRESH_MS,
        )
        .then((data) =>
          publish(key, {
            traffic: data.totals.combined,
            inbound: data.totals.inbound,
            outbound: data.totals.outbound,
            trafficAt: data.at,
            trafficPeriod: month,
            trafficError: data.warnings.join("；") || undefined,
          }),
        )
        .catch((error: Error) => publish(key, { trafficError: error.message }));
    }
    return () => {
      active = false;
      if (frame !== null) cancelAnimationFrame(frame);
      pending.clear();
    };
  }, [rowsKey, version, offset, month]);

  const displayed: Record<string, InstanceUsage> = { ...values };
  for (const instance of instances) {
    const key = instanceKey(instance);
    if (displayed[key]?.trafficPeriod && displayed[key].trafficPeriod !== month)
      displayed[key] = {
        ...displayed[key],
        traffic: undefined,
        inbound: undefined,
        outbound: undefined,
        trafficAt: undefined,
        trafficError: undefined,
      };
    const catalog = resourceCache.peek<Pick<Catalog, "types">>(
      pricePath(instance),
    );
    const traffic = resourceCache.peek<TrafficData>(
      monthlyTrafficPath(instance, offset),
    );
    const bundle = catalog && instanceBundle(catalog, instance);
    displayed[key] = {
      ...displayed[key],
      ...(catalog && {
        price: bundle?.price ?? null,
        allowance: bundle?.transfer ? bundle.transfer * 1024 ** 3 : null,
      }),
      ...(traffic && {
        traffic: traffic.totals.combined,
        inbound: traffic.totals.inbound,
        outbound: traffic.totals.outbound,
        trafficAt: traffic.at,
        trafficError: traffic.warnings.join("；") || undefined,
      }),
    };
  }
  const at = instances
    .map((instance) => displayed[instanceKey(instance)]?.trafficAt)
    .filter((value): value is string => !!value)
    .sort()[0];
  return { values: displayed, refresh, at };
}
