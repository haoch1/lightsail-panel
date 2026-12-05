import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../server/store.mjs";
import {
  ResourceSnapshots,
  snapshotKey,
} from "../server/resource-snapshots.mjs";
import { AwsGateway } from "../server/aws.mjs";
import { createApp } from "../server/app.mjs";
import { trafficRange } from "../shared/traffic.mjs";

function fixture(t) {
  const root = import.meta.dirname;
  const dir = mkdtempSync(join(root, "snapshots-"));
  const store = new Store(dir);
  const stores = [store];
  const account = store.saveAccount(
    { name: "QA", region: "us-east-1" },
    { accessKeyId: "NEVER_SAVE_KEY", secretAccessKey: "NEVER_SAVE_SECRET" },
  );
  t.after(() => {
    for (const s of stores) s.close();
    assert.ok(dir.startsWith(root));
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, account, dir, stores };
}
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

test("entry hydration reads bounded authorized snapshots without AWS, excludes old traffic periods, and prioritizes existing instances", async (t) => {
  const { store, account } = fixture(t);
  const now = Date.parse("2026-10-12T01:00:00Z");
  const cache = new ResourceSnapshots(store, {}, { now: () => now });
  const query = { accountId: account.id, region: "us-east-1" };
  const add = (path, value, extra = {}) =>
    cache.entries.set(snapshotKey(path, { ...query, ...extra }), {
      value,
      expires: now - 1,
    });
  add("/instances", { items: [], errors: [] }, { region: "empty" });
  add("/instances", { items: [{ id: "one" }], errors: [] });
  add("/ports", { items: [{ protocol: "tcp" }] }, { id: "one" });
  add("/catalog", { images: [], types: [], zones: [] });
  add(
    "/traffic",
    { start: "2026-09-01T00:00:00.000Z", totals: {} },
    { id: "one", range: "month", utcOffsetMinutes: "0" },
  );
  add(
    "/traffic",
    {
      start: trafficRange("7d", new Date(now), 0).start.toISOString(),
      totals: {},
    },
    { id: "one", range: "7d", utcOffsetMinutes: "0" },
  );
  add(
    "/instances",
    { items: [{ id: "unauthorized" }] },
    { accountId: "removed" },
  );
  add("/ssh-access", { privateKey: "NEVER_EMBED" });
  const rows = cache.initial("/instances");
  assert.equal(rows[0][1].items[0].id, "one");
  assert.ok(rows[0][1].snapshotStale);
  assert.equal(cache.active, 0);
  assert.equal(cache.queue.length, 0);
  assert.ok(!JSON.stringify(rows).includes("unauthorized"));
  assert.ok(!JSON.stringify(rows).includes("NEVER_EMBED"));
  assert.ok(
    !rows.some(
      ([key]) => key.startsWith("/catalog?") || key.startsWith("/traffic?"),
    ),
  );
  assert.ok(
    cache.initial("/launch").some(([key]) => key.startsWith("/catalog?")),
  );
  assert.ok(
    cache.initial("/traffic").some(([key]) => key.startsWith("/traffic?")),
  );
  const bytes = Buffer.byteLength(JSON.stringify(rows[0]));
  assert.equal(cache.initial("/instances", bytes).length, 1);
  assert.deepEqual(cache.initial("/instances", 1), []);
});

test("durable snapshots serve expired data immediately, deduplicate refreshes, and survive a service restart", async (t) => {
  const { store, account, dir, stores } = fixture(t);
  let now = Date.parse("2026-10-12T01:01:00Z"),
    calls = 0;
  const req = {
    path: "/api/instances",
    query: { accountId: account.id, region: "us-east-1", service: "lightsail" },
  };
  const first = new ResourceSnapshots(store, {}, { now: () => now });
  await first.read(req, async () => ({
    items: [++calls],
    errors: [],
    at: new Date(now).toISOString(),
  }));
  const disk = new Store(dir);
  const restarted = new ResourceSnapshots(disk, {}, { now: () => now });
  stores.push(disk);
  now += 10 * 60_000;
  const pending = deferred();
  const load = async () => {
    calls++;
    await pending.promise;
    return { items: [2], errors: [], at: new Date(now).toISOString() };
  };
  const result = await restarted.read(req, load);
  assert.deepEqual(result.items, [1]);
  assert.equal(result.snapshotStale, true);
  assert.equal(result.cacheExpiresAt, now + 30_000);
  await restarted.read(req, load);
  assert.equal(calls, 2);
  pending.resolve();
  await restarted.entries.get(snapshotKey(req.path, req.query)).pending;
  assert.deepEqual((await restarted.read(req, load)).items, [2]);
  assert.equal(calls, 2);
  assert.ok(!JSON.stringify(store.snapshots()).includes("NEVER_SAVE"));
});

test("failed and partial cloud reads retain the last successful snapshot and its timestamp", async (t) => {
  const { store, account } = fixture(t);
  let now = 1000;
  const cache = new ResourceSnapshots(store, {}, { now: () => now });
  const key = snapshotKey("/instances", {
    accountId: account.id,
    region: "us-east-1",
  });
  await cache.load(key, async () => ({
    items: ["live"],
    errors: [],
    at: "original",
  }));
  now = 300000;
  const partial = await cache.load(
    key,
    async () => ({ items: [], errors: [{ message: "AWS unavailable" }] }),
    true,
  );
  assert.deepEqual(partial.items, ["live"]);
  assert.equal(partial.at, "original");
  assert.match(partial.errors[0].message, /AWS unavailable/);
  assert.equal(store.snapshots()[0].value.at, "original");
  const failed = await cache.load(
    key,
    async () => {
      throw Error("offline");
    },
    true,
  );
  assert.deepEqual(failed.items, ["live"]);
  assert.equal(failed.snapshotStale, true);
});

test("background collection discovers all regions, warms prices and traffic without HTTP clients, and is bounded", async (t) => {
  const { store, account } = fixture(t);
  let active = 0,
    peak = 0,
    calls = [];
  const now = Date.parse("2026-10-12T01:00:00Z");
  const track = async (label, value) => {
    active++;
    peak = Math.max(peak, active);
    calls.push(label);
    await new Promise((r) => setTimeout(r, 5));
    active--;
    return value;
  };
  const gateway = {
    regions: () =>
      track(
        "regions",
        Array.from({ length: 8 }, (_, i) => ({ id: "r-" + i })),
      ),
    scan: (ids, _service, region) =>
      track("instances:" + region, {
        items: region === account.region ? [{ id: "one" }] : [],
        errors: [],
        at: new Date(now).toISOString(),
      }),
    bundles: () =>
      track("bundles", { types: [{ id: "micro", price: 7, transfer: 2048 }] }),
    traffic: (_target, range, _now, offset) =>
      track("traffic", {
        start: trafficRange(range, new Date(now), offset).start.toISOString(),
        totals: { combined: 123 },
        warnings: [],
      }),
    staticIps: () => track("static-ips", []),
  };
  const cache = new ResourceSnapshots(store, gateway, { now: () => now });
  await cache.collect();
  assert.equal(calls.filter((c) => c.startsWith("instances:")).length, 9);
  assert.ok(calls.includes("bundles") && calls.includes("traffic"));
  assert.ok(peak <= 4);
  const before = calls.length;
  await cache.collect();
  assert.equal(calls.length, before);
  assert.ok(store.snapshots().some((s) => s.key.startsWith("/traffic?")));
});

test("a preferred-region cleanup failure is observed while other region discovery is pending", async (t) => {
  const { store, account } = fixture(t);
  const regions = Promise.withResolvers();
  const cleanup = Promise.withResolvers();
  const scans = [];
  const cache = new ResourceSnapshots(store, {
    regions: () => regions.promise,
    scan: async (_ids, _service, region) => {
      scans.push(region);
      return { items: [], errors: [] };
    },
    bundles: async () => ({ types: [] }),
  });
  cache.entries.set(
    snapshotKey("/ports", {
      accountId: account.id,
      region: account.region,
      id: "gone",
    }),
    { value: { items: [] }, expires: Infinity },
  );
  store.deleteSnapshot = () => {
    cleanup.resolve();
    throw Error("database busy");
  };
  const running = cache.collect();
  await cleanup.promise;
  await new Promise(setImmediate);
  regions.resolve([{ id: "other" }]);
  await running;
  assert.deepEqual(scans, [account.region, "other"]);
});

test("a slow discovery region does not prevent the next collection deadline from refreshing known instances and traffic", async (t) => {
  const { store, account } = fixture(t);
  let now = Date.parse("2026-10-12T10:42:00Z"),
    generation = 1;
  const held = deferred(),
    started = deferred();
  t.after(() =>
    held.resolve({ items: [], errors: [], at: new Date(now).toISOString() }),
  );
  const gateway = {
    regions: async () => [{ id: account.region }, { id: "slow-region" }],
    scan: async (_ids, _service, region) => {
      if (region === "slow-region") {
        started.resolve();
        return held.promise;
      }
      return {
        items: [{ id: "one", generation }],
        errors: [],
        at: new Date(now).toISOString(),
      };
    },
    bundles: async () => ({ types: [] }),
    traffic: async (_target, range, _date, offset) => ({
      totals: { combined: generation },
      warnings: [],
      start: trafficRange(range, new Date(now), offset).start.toISOString(),
      at: new Date(now).toISOString(),
    }),
  };
  const cache = new ResourceSnapshots(store, gateway, { now: () => now });
  const running = cache.collect();
  await started.promise;
  assert.ok(cache.collecting);
  generation = 2;
  now = Date.parse("2026-10-12T10:50:00Z");
  const next = cache.collect();
  const known = [...cache.entries].filter(
    ([key]) =>
      /^(?:\/instances|\/traffic)\?/.test(key) && !key.includes("slow-region"),
  );
  await Promise.all(known.map(([, entry]) => entry.pending));
  const instance = cache.entries.get(
    snapshotKey("/instances", {
      accountId: account.id,
      region: account.region,
    }),
  );
  assert.equal(instance.value.items[0].generation, 2);
  assert.equal(instance.value.at, new Date(now).toISOString());
  assert.ok(
    [...cache.entries]
      .filter(([key]) => key.startsWith("/traffic?"))
      .every(([, entry]) => entry.value.totals.combined === 2),
  );
  assert.ok(cache.collecting); // Slow discovery is still pending; fresh resources are available.
  assert.ok(cache.active <= 4);
  held.resolve({ items: [], errors: [], at: new Date(now).toISOString() });
  await Promise.all([running, next]);
});

test("traffic snapshots are isolated by timezone and replaced when the calendar period changes", async (t) => {
  const { store, account } = fixture(t);
  let now = Date.parse("2026-10-31T23:00:00Z");
  const cache = new ResourceSnapshots(store, {}, { now: () => now });
  const req = {
    path: "/api/traffic",
    query: {
      accountId: account.id,
      region: "us-east-1",
      id: "one",
      range: "month",
      utcOffsetMinutes: "0",
    },
  };
  let calls = 0;
  const loader = async () => ({
    start: trafficRange("month", new Date(now), 0).start.toISOString(),
    totals: { combined: ++calls },
    warnings: [],
  });
  await cache.read(req, loader);
  assert.notEqual(
    snapshotKey(req.path, req.query),
    snapshotKey(req.path, { ...req.query, utcOffsetMinutes: "480" }),
  );
  now = Date.parse("2026-11-01T00:01:00Z");
  assert.equal((await cache.read(req, loader)).totals.combined, 2);
});

test("a traffic read that crosses midnight refreshes the new period before publishing", async (t) => {
  const { store, account } = fixture(t);
  let now = Date.parse("2026-10-31T15:59:59Z");
  const cache = new ResourceSnapshots(store, {}, { now: () => now });
  const key = snapshotKey("/traffic", {
    accountId: account.id,
    region: account.region,
    id: "web",
    range: "month",
    utcOffsetMinutes: "480",
  });
  let calls = 0;
  const result = await cache.load(key, () => {
    const start = trafficRange("month", new Date(now), 480).start.toISOString();
    now += 2000;
    return { start, totals: { combined: ++calls } };
  });
  assert.equal(calls, 2);
  assert.equal(result.start, "2026-10-31T16:00:00.000Z");
  assert.equal(store.snapshots()[0].value.start, result.start);
});

test("snapshot capacity evicts the oldest settled read and bounds an entirely pending queue", async (t) => {
  const { store, account } = fixture(t);
  const cache = new ResourceSnapshots(store, {});
  for (let n = 5000; n >= 1; n--)
    cache.entries.set("saved-" + n, { at: n, pending: n === 1 });
  const key = snapshotKey("/instances", {
    accountId: account.id,
    region: account.region,
  });
  await cache.load(key, () => ({ items: [] }));
  assert.equal(cache.entries.size, 5000);
  assert.ok(cache.entries.has("saved-1"));
  assert.ok(!cache.entries.has("saved-2"));
  for (const entry of cache.entries.values()) entry.pending = true;
  const busy = snapshotKey("/regions", { accountId: account.id });
  await assert.rejects(
    cache.load(busy, () => assert.fail()),
    { status: 503 },
  );
});

test("mutation invalidation detaches obsolete requests and removed accounts cannot reappear on disk", async (t) => {
  const { store, account } = fixture(t);
  const cache = new ResourceSnapshots(store, {
    scan: async () => ({ items: ["updated"], errors: [] }),
  });
  const key = snapshotKey("/instances", {
    accountId: account.id,
    region: "us-east-1",
  });
  await cache.load(key, async () => ({ items: ["running"], errors: [] }));
  const held = deferred();
  const old = cache.load(
    key,
    async () => {
      await held.promise;
      return { items: ["obsolete"], errors: [] };
    },
    true,
  );
  cache.invalidate((k) => k === "/api" + key);
  await cache.entries.get(key).pending;
  held.resolve();
  const settled = await old;
  assert.deepEqual(settled.items, ["updated"]);
  assert.equal(settled.snapshotRefreshing, false);
  assert.deepEqual(store.snapshots()[0].value.items, ["updated"]);
  const pending = deferred();
  const late = cache.load(
    key,
    async () => {
      await pending.promise;
      return { items: ["deleted"], errors: [] };
    },
    true,
  );
  store.deleteAccount(account.id);
  cache.accountsChanged();
  pending.resolve();
  await assert.rejects(late, { status: 404 });
  assert.deepEqual(store.snapshots(), []);
});

test("adding an account invalidates persisted aggregate membership before restart", (t) => {
  const { store, account } = fixture(t);
  const all = snapshotKey("/instances", { accountId: "all", region: "all" });
  const scoped = snapshotKey("/instances", {
    accountId: account.id,
    region: "all",
  });
  for (const [key, id] of [
    [all, "all"],
    [scoped, account.id],
  ]) {
    store.saveSnapshot(key, id, 1, 2, { items: [] });
  }
  store.saveAccount({ name: "New", region: "us-east-1" }, {});
  const cache = new ResourceSnapshots(store, {});
  assert.deepEqual([...cache.entries.keys()], [scoped]);
  store.saveAccount(
    { name: "Replacement", region: "us-west-1" },
    {},
    account.id,
  );
  cache.accountsChanged(account.id);
  assert.deepEqual([...cache.entries.keys()], []);
  assert.deepEqual(store.snapshots(), []);
});

test("resource keys only retain route inputs and migrate the freshest legacy alias", async (t) => {
  const { store, account } = fixture(t);
  const base = {
    accountId: account.id,
    password: "obsolete-sensitive-query",
    region: "us-east-1",
  };
  for (const path of ["/bundles", "/catalog", "/static-ips"]) {
    assert.equal(
      snapshotKey(path, { accountId: account.id }),
      snapshotKey(path, base),
    );
  }
  assert.equal(
    snapshotKey("/regions", base),
    snapshotKey("/regions", { accountId: account.id }),
  );
  assert.equal(
    snapshotKey("/traffic", { ...base, id: "web", utcOffsetMinutes: "+008" }),
    snapshotKey("/traffic", {
      accountId: account.id,
      id: "web",
      region: base.region,
      range: "month",
      utcOffsetMinutes: 8,
    }),
  );
  const canonical = snapshotKey("/catalog", base);
  const legacy =
    "/catalog?accountId=" +
    account.id +
    "&password=" +
    base.password +
    "&service=lightsail";
  store.saveSnapshot(canonical, account.id, 1, 2, { types: ["older"] });
  store.saveSnapshot(legacy, account.id, 3, 4, { types: ["newer"] });
  store.saveSnapshot(
    "/unknown?accountId=" + account.id + "&debug=private",
    account.id,
    5,
    6,
    {},
  );
  const regions = [];
  const cache = new ResourceSnapshots(store, {
    catalog: async (_account, _service, region) => {
      regions.push(region);
      return { types: [] };
    },
  });
  assert.deepEqual(
    store.snapshots().map((row) => row.key),
    [canonical],
  );
  assert.deepEqual(cache.entries.get(canonical).value.types, ["newer"]);
  await cache.load(canonical);
  assert.deepEqual(regions, ["us-east-1"]);
  const events = [];
  store.onEvent.add((type) => events.push(type));
  await cache.read(
    { path: "/api/catalog", query: { ...base, refresh: "1" } },
    () => ({ types: [] }),
  );
  assert.deepEqual(events, ["snapshot:" + encodeURIComponent(canonical)]);
  assert.ok(!JSON.stringify(cache.initial("/launch")).includes(base.password));
  assert.ok(!JSON.stringify(store.snapshots()).includes(base.password));
});

test("bundle-only price queries call GetBundles without GetBlueprints or GetRegions", async (t) => {
  const { store, account } = fixture(t);
  const gateway = new AwsGateway(store),
    calls = [];
  gateway.send = async (_account, _service, _region, command) => {
    calls.push(command);
    return {
      bundles: [
        {
          bundleId: "micro",
          isActive: true,
          supportedPlatforms: ["LINUX_UNIX"],
          price: 7,
        },
      ],
    };
  };
  assert.equal(
    (await gateway.bundles(account.id, "lightsail", "us-east-1")).types[0]
      .price,
    7,
  );
  assert.deepEqual(calls, ["GetBundles"]);
});

test("persisted snapshots remain authenticated and explicit refresh waits for actual results", async (t) => {
  const { store, account } = fixture(t);
  const gate = deferred();
  let held = false,
    calls = 0;
  const gateway = {
    scan: async () => {
      calls++;
      if (held) await gate.promise;
      return {
        items: [],
        errors: [],
        scanned: 1,
        at: new Date().toISOString(),
      };
    },
  };
  const app = createApp(store, gateway),
    server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  t.after(() => new Promise((r) => server.close(r)));
  const session = store.createSession(),
    url = `http://127.0.0.1:${server.address().port}/api/instances?accountId=${account.id}&region=us-east-1&service=lightsail`;
  const headers = { Cookie: `panel_session=${session.token}` };
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers })).status, 200);
  held = true;
  let completed = false;
  const manual = fetch(url + "&refresh=1", { headers }).then((r) => {
    completed = true;
    return r;
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(completed, false);
  const cached = await fetch(url, { headers });
  assert.equal(cached.headers.get("X-Panel-Cache"), "hit");
  gate.resolve();
  assert.equal((await manual).status, 200);
  assert.equal(calls, 2);
});
