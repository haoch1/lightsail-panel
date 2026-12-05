import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../server/store.mjs";
import { createApp } from "../server/app.mjs";
import { trafficLimitKey } from "../server/traffic-guard.mjs";
import { snapshotKey } from "../server/resource-snapshots.mjs";
import { registerAccounts } from "../server/http/accounts.mjs";
import { registerInstances } from "../server/http/instances.mjs";
import { registerMonitoring } from "../server/http/monitoring.mjs";
import { registerNetworking } from "../server/http/networking.mjs";

function routes(services) {
  const handlers = new Map();
  const app = {
    get() {},
    post: (path, handler) => handlers.set("POST " + path, handler),
    delete: (path, handler) => handlers.set("DELETE " + path, handler),
  };
  registerAccounts(app, services);
  registerInstances(app, services);
  registerMonitoring(app, services);
  registerNetworking(app, services);
  return async (route, body, params = {}) => {
    const res = {
      statusCode: 200,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(value) {
        this.value = value;
      },
    };
    await handlers.get(route)({ body, params }, res);
    return res;
  };
}

const launch = {
  accountId: "first",
  region: "us-east-1",
  name: "test-instance",
  imageId: "test-image",
  instanceType: "test-bundle",
  token: "a32f878a-12e6-41f5-a6a0-8c0121a7225a",
  userData: "example startup script",
};
const audited = (_action, _target, _account, operation) => operation("audit");

test("concurrent launches share one AWS submission and reserve the token across accounts", async () => {
  const pending = Promise.withResolvers();
  const launchRequests = new Map();
  const saved = new Map();
  let submissions = 0,
    invalidations = 0;
  const request = routes({
    store: { launchNetwork: (key) => saved.get(key) },
    gateway: {
      launch: () => {
        submissions++;
        return pending.promise;
      },
    },
    audited,
    launchRequests,
    launchNetwork: {
      enqueue(input) {
        const job = {
          accountId: input.accountId,
          fingerprint: launchRequests.get(input.token).fingerprint,
        };
        saved.set(input.token, job);
        return job;
      },
      view: (job) => job,
    },
    invalidateMutation(path, input) {
      assert.equal(path, "/launch");
      assert.equal(input.token, launch.token);
      invalidations++;
    },
  });
  const submit = (body) => request("POST /api/launch", body);
  const first = submit(launch);
  const second = submit(launch);
  assert.match(launchRequests.get(launch.token).fingerprint, /^[0-9a-f]{64}$/);
  const conflict = await submit({ ...launch, accountId: "second" });
  assert.equal(conflict.statusCode, 409);
  assert.equal(submissions, 1);
  pending.resolve({ operations: [] });
  assert.deepEqual((await first).value, (await second).value);
  assert.equal(launchRequests.size, 0);
  assert.equal((await submit(launch)).statusCode, 200);
  assert.equal(submissions, 1);
  assert.equal(invalidations, 1);
});

test("a rejected launch releases its reservation without invalidating resources", async () => {
  const launchRequests = new Map();
  const request = routes({
    store: { launchNetwork: () => null },
    gateway: {
      launch: async () => {
        throw Error("launch failed");
      },
    },
    invalidateMutation: () => assert.fail("unexpected invalidation"),
    audited,
    launchRequests,
  });
  await assert.rejects(request("POST /api/launch", launch), /launch failed/);
  assert.equal(launchRequests.size, 0);
});

test("shutdown tracks traffic limit configuration through its failure audit", async () => {
  const pending = Promise.withResolvers();
  const calls = [];
  const request = routes({
    trafficGuard: { configure: () => pending.promise },
    store: { audit: (entry) => calls.push(entry.status) },
    track(promise) {
      calls.push("start");
      return promise.finally(() => calls.push("settled"));
    },
  });
  const result = request("POST /api/traffic-limit", {
    accountId: "first",
    id: "vm",
    region: "us-east-1",
    enabled: true,
    thresholdPercent: 90,
  });
  assert.deepEqual(calls, ["start"]);
  pending.reject(Error("unavailable"));
  await assert.rejects(result, /unavailable/);
  assert.deepEqual(calls, ["start", "failed", "settled"]);
});

test("successful mutations invalidate their scope before the response needs to finish", async () => {
  const changed = [],
    retired = [];
  const account = { id: "first", name: "test" };
  const request = routes({
    store: {
      account: () => account,
      saveAccount: () => account,
      deleteAccount() {},
    },
    gateway: {
      identity: async () => ({}),
      invalidate: (id) => retired.push(id),
      perform: async () => ({}),
      staticIpOperation: async () => ({}),
      updatePorts: async () => ({}),
    },
    launchNetwork: { run: (_input, _resource, perform) => perform() },
    accountsChanged(id) {
      assert.equal(id, account.id);
      changed.push("/accounts");
    },
    invalidateMutation: (path, input) => {
      assert.equal(input.accountId, account.id);
      changed.push(path);
    },
    audited,
  });
  const target = { accountId: account.id, region: "us-east-1", id: "vm" };
  await request("POST /api/accounts", {
    name: "test",
    accessKeyId: "test",
    secretAccessKey: "test",
  });
  await request("POST /api/instances/action", { ...target, action: "start" });
  await request("POST /api/static-ips", {
    ...target,
    name: "ip",
    action: "allocate",
  });
  await request("POST /api/ports", {
    ...target,
    close: true,
    portInfo: { protocol: "tcp", fromPort: 22, toPort: 22 },
  });
  await request("DELETE /api/accounts/:id", null, { id: account.id });
  assert.deepEqual(changed, [
    "/accounts",
    "/instances/action",
    "/static-ips",
    "/ports",
    "/accounts",
  ]);
  assert.deepEqual(retired, [account.id]);
});

test("manual start/stop revokes traffic restart ownership before AWS submission", async () => {
  const calls = [];
  let blocked = true;
  const request = routes({
    audited,
    trafficGuard: {
      manualIntervention: (v) => calls.push("manual:" + v.action),
    },
    launchNetwork: {
      run(_target, _resource, perform) {
        if (blocked) throw Error("previous operation pending");
        return perform();
      },
    },
    gateway: {
      perform: async (v) => {
        calls.push("aws:" + v.action);
        if (v.action === "stop") throw Error("ambiguous response");
        return {};
      },
    },
  });
  const target = { accountId: "first", region: "us-east-1", id: "vm" };
  const submit = (action) =>
    request("POST /api/instances/action", { ...target, action });
  await assert.rejects(submit("start"), /previous operation/);
  assert.deepEqual(calls, []);
  blocked = false;
  assert.equal((await submit("start")).statusCode, 200);
  await assert.rejects(submit("stop"), /ambiguous response/);
  assert.equal((await submit("enable-ipv6")).statusCode, 200);
  assert.deepEqual(calls, [
    "manual:start",
    "aws:start",
    "manual:stop",
    "aws:stop",
    "aws:enable-ipv6",
  ]);
});

test("panel power actions clear durable guard ownership and passive inventory does not duplicate guard jobs", async (t) => {
  const dir = mkdtempSync(join(import.meta.dirname, "http-traffic-"));
  const store = new Store(dir);
  const account = store.saveAccount({ name: "test", region: "us-east-1" }, {});
  const session = store.createSession();
  const target = {
    accountId: account.id,
    region: "us-east-1",
    service: "lightsail",
  };
  const ruleFor = (id) => ({
    ...target,
    id,
    key: trafficLimitKey({ ...target, id }),
    revision: "original-" + id,
    instanceArn: `arn:${id}`,
    enabled: true,
    status: "stopped",
    autoStoppedMonth: "2026-10",
  });
  for (const id of ["manual-start", "manual-stop"])
    store.saveTrafficLimit(ruleFor(id));
  store.saveTrafficLimit({
    ...ruleFor("guard-start"),
    status: "starting",
    pendingStart: { auditId: "guard-audit", month: "2026-11" },
  });
  store.saveTrafficLimit({
    ...ruleFor("guard-stop"),
    status: "stopping",
    pendingStop: true,
  });
  const actions = [];
  const gateway = {
    async scan() {
      return {
        items: [
          { ...target, id: "guard-start", state: "pending" },
          { ...target, id: "guard-stop", state: "stopping" },
          { ...target, id: "external", state: "pending" },
        ],
        errors: [],
      };
    },
    async perform(input) {
      const rule = store.trafficLimit(trafficLimitKey(input));
      assert.ok(
        !rule.autoStoppedMonth && !rule.pendingStart && !rule.pendingStop,
      );
      assert.notEqual(rule.revision, "original-" + input.id);
      actions.push(input.action);
      return { operations: [] };
    },
  };
  const app = createApp(store, gateway, {
    dist: "missing-dist",
    publicOrigin: "",
    deferWorkers: true,
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    store.close();
    assert.ok(
      dir.startsWith(import.meta.dirname + "\\") ||
        dir.startsWith(import.meta.dirname + "/"),
    );
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = {
    Cookie: `panel_session=${session.token}`,
    "X-CSRF-Token": session.csrf,
    "Content-Type": "application/json",
    Origin: base,
  };
  for (const action of ["start", "stop"]) {
    const response = await fetch(base + "/api/instances/action", {
      method: "POST",
      headers,
      body: JSON.stringify({ ...target, action, id: "manual-" + action }),
    });
    assert.equal(response.status, 200, await response.text());
  }
  assert.deepEqual(actions, ["start", "stop"]);
  const inventory = await fetch(
    base + "/api/instances?" + new URLSearchParams(target),
    { headers },
  );
  assert.equal(inventory.status, 200);
  await inventory.json();
  const watched = store
    .launchNetworks()
    .flatMap((j) => j.instances.map((i) => i.name));
  assert.ok(watched.includes("external"));
  assert.ok(
    !watched.includes("guard-start") && !watched.includes("guard-stop"),
  );
});

test("app invalidates instance snapshots and emits resource updates when a guard restart confirms", async (t) => {
  const dir = mkdtempSync(join(import.meta.dirname, "http-traffic-events-"));
  const store = new Store(dir);
  const account = store.saveAccount({ name: "test", region: "us-east-1" }, {});
  const target = {
    accountId: account.id,
    region: "us-east-1",
    service: "lightsail",
    id: "vm",
  };
  const key = trafficLimitKey(target);
  const now = Date.now();
  const date = new Date(now);
  const previousMonth = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 1, 1),
  )
    .toISOString()
    .slice(0, 7);
  store.saveTrafficLimit({
    ...target,
    key,
    revision: "rule",
    enabled: true,
    status: "stopped",
    instanceArn: "arn:vm",
    autoStoppedMonth: previousMonth,
    nextCheckAt: now,
  });
  const instanceKey = snapshotKey("/instances", target);
  const items = (state) => [{ ...target, name: target.id, state }];
  store.saveSnapshot(instanceKey, account.id, now - 1000, now + 60000, {
    items: items("stopped"),
    errors: [],
  });
  let state = "stopped",
    calls = 0;
  const gateway = {
    async send(_account, _service, _region, command) {
      assert.equal(command, "GetInstance");
      return {
        instance: { arn: "arn:vm", bundleId: "micro", state: { name: state } },
      };
    },
    async perform(input) {
      assert.equal(input.action, "start");
      calls++;
      state = "running";
      return { operations: [] };
    },
    async scan() {
      return { items: items(state), errors: [] };
    },
    close() {},
  };
  const events = [],
    confirmed = Promise.withResolvers(),
    refreshed = Promise.withResolvers();
  store.onEvent.add((type, data) => {
    events.push(type);
    if (
      type === "audit" &&
      data?.action === "traffic-auto-start" &&
      data.status === "success"
    )
      confirmed.resolve();
    if (
      type === "snapshot:" + encodeURIComponent(instanceKey) &&
      data?.value?.items?.[0]?.state === "running"
    )
      refreshed.resolve();
  });
  const app = createApp(store, gateway, {
    dist: "missing-dist",
    deferWorkers: true,
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(async () => {
    if (server.listening) await app.locals.shutdown(server);
    store.close();
    assert.ok(
      dir.startsWith(import.meta.dirname + "\\") ||
        dir.startsWith(import.meta.dirname + "/"),
    );
    rmSync(dir, { recursive: true, force: true });
  });
  app.locals.startWorkers();
  await Promise.race([
    Promise.all([confirmed.promise, refreshed.promise]),
    new Promise((_, reject) => {
      const signal = AbortSignal.timeout(5000);
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
    }),
  ]);
  const rule = store.trafficLimit(key);
  assert.equal(calls, 1);
  assert.equal(rule.status, "monitoring");
  assert.ok(!rule.autoStoppedMonth);
  assert.ok(
    events.some((event) =>
      event.startsWith("snapshot:" + encodeURIComponent("/traffic-limit?")),
    ),
  );
  assert.equal(store.launchNetworks().length, 0);
  assert.equal(
    store.logs().filter((row) => row.action === "traffic-auto-start").length,
    1,
  );
});
