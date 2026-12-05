import { AUTO_REFRESH_MS, nextRefreshAt } from "../shared/refresh-policy.ts";
import { trafficRange } from "../shared/traffic.mjs";
import { scrubError } from "./aws/shared.mjs";

const regionalDefaults = new Set(["/bundles", "/catalog", "/static-ips"]);
const snapshotPaths = new Set([
  "/regions",
  "/instances",
  "/ports",
  "/traffic",
  ...regionalDefaults,
]);

export function snapshotKey(path, query) {
  path = path.replace(/^\/api(?=\/)/, "");
  const params = new URLSearchParams({ service: "lightsail" });
  if (query.accountId !== undefined) params.set("accountId", query.accountId);
  if (path !== "/regions") {
    const region =
      query.region ?? (regionalDefaults.has(path) ? "us-east-1" : undefined);
    if (region !== undefined) params.set("region", region);
  }
  if ((path === "/ports" || path === "/traffic") && query.id !== undefined)
    params.set("id", query.id);
  if (path === "/traffic") {
    params.set("range", query.range || "month");
    params.set("utcOffsetMinutes", String(Number(query.utcOffsetMinutes || 0)));
  }
  params.sort();
  return path + "?" + params;
}

export function canonicalStoredKey(key, accountId) {
  const [path, search] = key.split("?");
  if (!snapshotPaths.has(path)) return null;
  const q = Object.fromEntries(new URLSearchParams(search));
  if (!q.accountId || (accountId !== undefined && accountId !== q.accountId))
    return null;
  if (path !== "/static-ips" && q.service && q.service !== "lightsail")
    return null;
  if (path !== "/regions" && !regionalDefaults.has(path) && !q.region)
    return null;
  if ((path === "/ports" || path === "/traffic") && !q.id) return null;
  if (path === "/traffic") {
    const offset = Number(q.utcOffsetMinutes || 0);
    if (
      !["month", "today", "7d", "30d"].includes(q.range || "month") ||
      !Number.isInteger(offset) ||
      offset < -720 ||
      offset > 840
    )
      return null;
  }
  return snapshotKey(path, q);
}

const entryResources = {
  "/": ["/instances", "/regions", "/bundles", "/traffic"],
  "/index.html": ["/instances", "/regions", "/bundles", "/traffic"],
  "/instances": ["/instances", "/regions", "/bundles", "/traffic"],
  "/launch": ["/regions", "/catalog"],
  "/ips": ["/regions", "/static-ips"],
  "/firewall": ["/instances", "/regions", "/ports"],
  "/traffic": ["/instances", "/regions", "/traffic"],
};

/** Durable successful reads; stale snapshots are served while bounded workers refresh them. */
export class ResourceSnapshots {
  constructor(store, gateway, { now = Date.now } = {}) {
    this.store = store;
    this.gateway = gateway;
    this.now = now;
    let saved = store.snapshots();
    const changes = [];
    for (const row of saved) {
      const key = canonicalStoredKey(row.key, row.account_id);
      if (key !== row.key) changes.push([row.key, key]);
    }
    if (changes.length) {
      store.rekeySnapshots(changes);
      saved = store.snapshots();
    }
    this.entries = new Map(
      saved.map((row) => [
        row.key,
        {
          value: row.value,
          at: row.at,
          expires: row.expires,
        },
      ]),
    );
    this.active = 0;
    this.queue = [];
    this.stopped = false;
    this.stop = this.stop.bind(this);
    store.onClose.add(this.stop);
  }
  ttl(key) {
    return key.startsWith("/regions?")
      ? 15 * 60_000
      : /^\/(?:bundles|catalog)\?/.test(key)
        ? 60 * 60_000
        : AUTO_REFRESH_MS;
  }
  usable(key, entry) {
    if (!entry?.value) return false;
    if (!key.startsWith("/traffic?")) return true;
    const q = new URLSearchParams(key.split("?")[1]);
    // A previous day's/month's total must never be displayed as the current period.
    const start = trafficRange(
      q.get("range"),
      new Date(this.now()),
      Number(q.get("utcOffsetMinutes")),
    ).start.toISOString();
    return !entry.value.start || entry.value.start === start;
  }
  view(key, entry) {
    const value = { ...entry.value };
    const now = this.now();
    if (entry.error) {
      if (key.startsWith("/instances?")) {
        const q = new URLSearchParams(key.split("?")[1]);
        value.errors = [
          {
            account:
              this.store.accounts().find((a) => a.id === q.get("accountId"))
                ?.name || "AWS",
            region: q.get("region"),
            message: entry.error,
          },
        ];
      } else if (key.startsWith("/traffic?"))
        value.warnings = [...(value.warnings || []), entry.error];
    }
    return {
      ...value,
      // A stale response gets a short browser recheck deadline, never an expired
      // deadline that would cause an immediate refresh loop while AWS is pending.
      cacheExpiresAt: entry.expires > now ? entry.expires : now + 30_000,
      snapshotAt: entry.at,
      snapshotStale: !!entry.error || entry.expires <= now,
      snapshotRefreshing: !!entry.pending,
      snapshotError: entry.error || undefined,
    };
  }
  initial(path, budget = 512 * 1024) {
    const allowed = Object.hasOwn(entryResources, path)
      ? entryResources[path]
      : [];
    if (!allowed.length) return [];
    const accounts = new Set(this.store.accounts().map((a) => a.id));
    const resources = [];
    let size = 0;
    const priority = (key, entry) =>
      key.startsWith("/instances?") && entry.value?.items?.length
        ? 0
        : key.startsWith("/regions?")
          ? 1
          : key.startsWith("/bundles?")
            ? 2
            : 3;
    const entries = [...this.entries].sort(
      (a, b) => priority(...a) - priority(...b),
    );
    for (const [key, entry] of entries) {
      if (resources.length >= 512) break;
      const [resource, query] = key.split("?");
      const q = new URLSearchParams(query);
      if (
        !allowed.includes(resource) ||
        !accounts.has(q.get("accountId")) ||
        !this.usable(key, entry) ||
        (resource === "/traffic" &&
          q.get("range") !== "month" &&
          path !== "/traffic")
      )
        continue;
      // HTML reads existing snapshots only; they never start or await an AWS request.
      const row = [key, this.view(key, entry)];
      const bytes = Buffer.byteLength(JSON.stringify(row));
      if (size + bytes > budget) continue;
      resources.push(row);
      size += bytes;
    }
    return resources;
  }
  schedule(task, key, priority) {
    return new Promise((resolve, reject) => {
      this.queue[priority ? "unshift" : "push"]({ task, key, resolve, reject });
      this.drain();
    });
  }
  drain() {
    while (!this.stopped && this.active < 4 && this.queue.length) {
      const { task, resolve, reject } = this.queue.shift();
      this.active++;
      Promise.resolve()
        .then(task)
        .then(resolve, reject)
        .finally(() => {
          this.active--;
          this.drain();
        });
    }
  }
  async load(key, loader = this.loader(key), force = false, priority = false) {
    if (this.stopped) throw Error("面板已停止");
    this.checkAccount(key);
    let entry = this.entries.get(key);
    if (entry?.pending) {
      if (priority) {
        const index = this.queue.findIndex((task) => task.key === key);
        if (index > 0) this.queue.unshift(...this.queue.splice(index, 1));
      }
      return entry.pending;
    }
    if (!force && entry?.expires > this.now() && this.usable(key, entry))
      return this.view(key, entry);
    if (!force && entry?.expires > this.now() && entry?.error)
      throw Error(entry.error);
    if (!entry && this.entries.size >= 5000) {
      let oldest;
      let oldestAt = Infinity;
      for (const [saved, candidate] of this.entries) {
        if (!candidate.pending && (candidate.at ?? 0) < oldestAt) {
          oldest = saved;
          oldestAt = candidate.at ?? 0;
        }
      }
      if (oldest === undefined)
        throw Object.assign(Error("资源读取队列已满"), { status: 503 });
      this.entries.delete(oldest);
      this.store.deleteSnapshot(oldest);
    }
    if (!this.usable(key, entry)) entry = { expires: 0 };
    this.entries.set(key, entry);
    entry.pending = this.schedule(
      async () => {
        if (this.stopped || this.entries.get(key) !== entry) return;
        const value = await loader();
        if (
          !this.stopped &&
          this.entries.get(key) === entry &&
          key.startsWith("/traffic?") &&
          !this.usable(key, { value })
        ) {
          // A metric request may finish after the local day/month changed.
          const current = await loader();
          if (!this.usable(key, { value: current }))
            throw Error("流量统计时段已变更，请重新加载");
          return current;
        }
        return value;
      },
      key,
      priority,
    )
      .then((value) => {
        if (this.stopped || this.entries.get(key) !== entry) return;
        const problems = [
          ...(value.errors || []).map((e) => e.message),
          ...(value.warnings || []),
        ];
        if (problems.length)
          throw Object.assign(Error(problems.join("；")), { result: value });
        const at = this.now();
        const expires = nextRefreshAt(at, this.ttl(key));
        const q = new URLSearchParams(key.split("?")[1]);
        if (
          !this.store.saveSnapshot(key, q.get("accountId"), at, expires, value)
        ) {
          this.entries.delete(key);
          return;
        }
        Object.assign(entry, { value, at, expires, error: undefined });
        this.store.emit("snapshot:" + encodeURIComponent(key), { value });
      })
      .catch((error) => {
        if (this.stopped || this.entries.get(key) !== entry) return;
        entry.error = scrubError(error);
        entry.expires = nextRefreshAt(this.now());
        if (!this.usable(key, entry)) entry.value = undefined;
        if (!entry.value && this.usable(key, { value: error.result }))
          entry.value = error.result;
        this.store.emit("snapshot:" + encodeURIComponent(key), {
          error: entry.error,
        });
        if (!entry.value) throw error;
      })
      .finally(() => {
        entry.pending = undefined;
      })
      .then(() => {
        if (this.stopped)
          throw Object.assign(Error("面板已停止"), { status: 503 });
        if (this.entries.get(key) === entry) return this.view(key, entry);
        // A mutation may have completed while this reader was waiting. Join
        // its replacement outside the worker so the queue cannot deadlock.
        if (this.entries.has(key)) return this.load(key);
        this.checkAccount(key);
        throw Object.assign(Error("资源已变更，请重新加载"), { status: 409 });
      });
    return entry.pending;
  }
  read(req, loader) {
    const key = snapshotKey(req.path, req.query);
    this.checkAccount(key);
    const entry = this.entries.get(key);
    const force = req.query.refresh === "1";
    const available = this.usable(key, entry);
    req.res?.setHeader("X-Panel-Cache", available ? "hit" : "miss");
    if (!force && available) {
      if (entry.expires <= this.now())
        void this.load(key, loader, false, true).catch(() => {});
      return Promise.resolve(this.view(key, entry));
    }
    return this.load(key, loader, force, true);
  }
  checkAccount(key) {
    const id = new URLSearchParams(key.split("?")[1]).get("accountId");
    if (id !== "all" && !this.store.hasAccount(id))
      throw Object.assign(Error("AWS 账户不存在"), { status: 404 });
  }
  loader(key) {
    const [path, search] = key.split("?");
    const q = Object.fromEntries(new URLSearchParams(search));
    const target = {
      accountId: q.accountId,
      region: q.region,
      id: q.id,
      service: "lightsail",
    };
    if (path === "/regions")
      return async () => ({
        items: await this.gateway.regions(
          this.store.account(q.accountId),
          "lightsail",
        ),
      });
    if (path === "/instances")
      return () =>
        this.gateway.scan(
          q.accountId === "all"
            ? this.store.accounts().map((a) => a.id)
            : [q.accountId],
          "lightsail",
          q.region,
        );
    if (path === "/bundles")
      return () => this.gateway.bundles(q.accountId, "lightsail", q.region);
    if (path === "/catalog")
      return () => this.gateway.catalog(q.accountId, "lightsail", q.region);
    if (path === "/traffic")
      return () =>
        this.gateway.traffic(
          target,
          q.range,
          new Date(this.now()),
          Number(q.utcOffsetMinutes),
        );
    if (path === "/ports") return () => this.gateway.ports(target);
    if (path === "/static-ips")
      return async () => ({
        items: await this.gateway.staticIps(q.accountId, q.region),
        at: new Date(this.now()).toISOString(),
      });
    throw Error("不支持的资源快照");
  }
  invalidate(matches) {
    for (const [key, old] of this.entries)
      if (matches("/api" + key)) {
        const entry = { value: old.value, at: old.at, expires: 0 };
        this.entries.set(key, entry);
        this.store.expireSnapshot(key);
        void this.load(key).catch(() => {});
      }
  }
  accountsChanged(changedId) {
    const ids = new Set(this.store.accounts().map((a) => a.id));
    for (const key of this.entries.keys()) {
      const id = new URLSearchParams(key.split("?")[1]).get("accountId");
      if (id === "all" || id === changedId || !ids.has(id))
        this.entries.delete(key);
    }
    if (this.collecting) this.recollect = true;
    else void this.collect();
  }
  start() {
    // Tests with partial gateways do not start unrelated cloud work.
    if (
      this.stopped ||
      this.timer ||
      !["scan", "regions", "bundles", "traffic"].every(
        (name) => typeof this.gateway[name] === "function",
      )
    )
      return;
    void this.collect();
    const tick = () => {
      if (this.stopped) return;
      this.timer = setTimeout(
        () => {
          void this.collect();
          tick();
        },
        nextRefreshAt(this.now()) - this.now() + 50,
      );
      this.timer.unref();
    };
    tick();
  }
  async collect() {
    if (this.stopped) return;
    if (this.collecting) {
      // Discovery in a slow region must not hold already known resources at an
      // old timestamp for an entire collection cycle. The worker queue remains
      // bounded, and pending reads still share their existing promise.
      for (const [key, entry] of this.entries)
        if (!entry.pending && entry.expires <= this.now())
          void this.load(
            key,
            undefined,
            false,
            key.startsWith("/traffic?") ||
              (key.startsWith("/instances?") && !!entry.value?.items?.length),
          ).catch(() => {});
      return this.collecting;
    }
    if (
      typeof this.gateway.scan !== "function" ||
      typeof this.gateway.bundles !== "function"
    )
      return;
    const attempt = (key) =>
      this.load(key).catch(() => this.entries.get(key)?.value);
    const key = (path, q) => snapshotKey(path, q);
    this.collecting = (async () => {
      // Previously requested ranges, timezones and details remain available without a browser.
      const existing = [...this.entries.keys()];
      const offsetsByInstance = new Map();
      for (const saved of existing) {
        if (!saved.startsWith("/traffic?")) continue;
        const q = new URLSearchParams(saved.split("?")[1]);
        const scope = JSON.stringify([
          q.get("accountId"),
          q.get("region"),
          q.get("id"),
        ]);
        if (!offsetsByInstance.has(scope))
          offsetsByInstance.set(scope, new Set());
        offsetsByInstance.get(scope).add(q.get("utcOffsetMinutes"));
      }
      const work = this.store.accounts().map(async (account) => {
        const base = { accountId: account.id, service: "lightsail" };
        const scanRegion = async (region) => {
          const q = { ...base, region };
          const result = await attempt(key("/instances", q));
          if (this.stopped) return;
          if (result && !result.errors?.length && !result.snapshotError) {
            const ids = new Set(result.items.map((item) => item.id));
            for (const saved of this.entries.keys()) {
              if (!/^\/(?:traffic|ports)\?/.test(saved)) continue;
              const p = new URLSearchParams(saved.split("?")[1]);
              if (
                p.get("accountId") === account.id &&
                p.get("region") === region &&
                !ids.has(p.get("id"))
              ) {
                this.entries.delete(saved);
                this.store.deleteSnapshot(saved);
              }
            }
          }
          const tasks = [];
          if (typeof this.gateway.staticIps === "function")
            tasks.push(attempt(key("/static-ips", q)));
          if (result?.items?.length) {
            tasks.push(attempt(key("/bundles", q)));
            for (const item of result.items) {
              const scope = JSON.stringify([account.id, region, item.id]);
              const offsets = new Set([
                String(-new Date(this.now()).getTimezoneOffset()),
                ...(offsetsByInstance.get(scope) || []),
              ]);
              for (const offset of offsets)
                tasks.push(
                  attempt(
                    key("/traffic", {
                      ...q,
                      id: item.id,
                      range: "month",
                      utcOffsetMinutes: offset,
                    }),
                  ),
                );
            }
          }
          await Promise.all(tasks);
        };
        const discover = async () => {
          const regions = await attempt(key("/regions", base));
          if (this.stopped) return [];
          const others = [
            ...new Set((regions?.items || []).map((r) => r.id)),
          ].filter((r) => r !== account.region);
          const known = new Set(
            others.filter(
              (r) =>
                this.entries.get(key("/instances", { ...base, region: r }))
                  ?.value?.items?.length,
            ),
          );
          await Promise.all([...known].map(scanRegion));
          return others.filter((r) => !known.has(r));
        };
        // Observe both promises immediately. A regional storage failure may
        // settle long before the region-list request returns.
        const [, discovery] = await Promise.allSettled([
          scanRegion(account.region),
          discover(),
        ]);
        if (!this.stopped && discovery.status === "fulfilled")
          await Promise.all(discovery.value.map(scanRegion));
      });
      const subscribed = existing.filter(
        (k) => !/^\/(?:instances|regions|bundles|static-ips)\?/.test(k),
      );
      await Promise.all([...work, ...subscribed.map(attempt)]);
    })()
      .catch(() => {})
      .finally(() => {
        this.collecting = undefined;
        if (this.recollect && !this.stopped) {
          this.recollect = false;
          void this.collect();
        }
      });
    return this.collecting;
  }
  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const task of this.queue.splice(0)) task.reject(Error("面板已停止"));
    this.store.onClose.delete(this.stop);
  }
}
