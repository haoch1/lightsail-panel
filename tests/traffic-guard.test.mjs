import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../server/store.mjs";
import { TrafficGuard, TRAFFIC_CHECK_MS } from "../server/traffic-guard.mjs";
import { AwsGateway } from "../server/aws.mjs";
import { trafficRange } from "../shared/traffic.mjs";
import { createApp } from "../server/app.mjs";
import { trafficLimit } from "../server/validation.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(import.meta.dirname, "lightsail-panel-guard-"));
  const store = new Store(dir);
  const account = store.saveAccount(
    { name: "test", region: "us-east-1" },
    { accessKeyId: "test-key", secretAccessKey: "test-secret" },
  );
  const target = {
    accountId: account.id,
    region: "ap-southeast-1",
    service: "lightsail",
    id: "example",
  };
  let now = Date.parse("2026-10-10T12:43:00Z");
  const instance = {
    name: target.id,
    arn: "arn:aws:lightsail:ap-southeast-1:123456789012:Instance/test",
    bundleId: "micro",
    state: { name: "running" },
  };
  let allowance = 100,
    used = 80,
    warnings = [],
    stops = 0,
    starts = 0,
    calls = 0;
  const offsets = [];
  const gateway = {
    send: async (_account, _service, region, command) => {
      calls++;
      assert.equal(region, target.region);
      if (command === "GetInstance")
        return { instance: structuredClone(instance) };
      if (command === "GetOperation")
        return { operation: { status: "Succeeded" } };
      if (command === "GetBundles")
        return {
          bundles: [
            { bundleId: instance.bundleId, transferPerMonthInGb: allowance },
          ],
        };
      throw Error(command);
    },
    traffic: async (t, range, date, offset) => {
      assert.equal(t.id, target.id);
      assert.equal(range, "month");
      offsets.push(offset);
      const window = trafficRange(range, date, offset);
      return {
        totals: { combined: used === null ? null : used * 1024 ** 3 },
        warnings,
        start: window.start.toISOString(),
        end: window.end.toISOString(),
      };
    },
    perform: async (input) => {
      assert.ok(["stop", "start"].includes(input.action));
      assert.deepEqual(input, { ...target, action: input.action });
      const count = input.action === "stop" ? ++stops : ++starts;
      return { operations: [{ id: `${input.action}-${count}` }] };
    },
  };
  const guard = new TrafficGuard(
    store,
    gateway,
    () => {},
    () => now,
  );
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    store,
    dir,
    target,
    gateway,
    guard,
    instance,
    offsets,
    configure: (enabled = true, percent = 90) =>
      guard.configure({
        ...target,
        enabled,
        thresholdPercent: percent,
        utcOffsetMinutes: 480,
      }),
    get stops() {
      return stops;
    },
    get starts() {
      return starts;
    },
    get calls() {
      return calls;
    },
    set used(v) {
      used = v;
    },
    set allowance(v) {
      allowance = v;
    },
    set warnings(v) {
      warnings = v;
    },
    advance: () => {
      now += TRAFFIC_CHECK_MS;
    },
    get now() {
      return now;
    },
    set now(v) {
      now = typeof v === "string" ? Date.parse(v) : v;
    },
  };
}

const auditEntries = (f, action = "traffic-auto-start") =>
  f.store.logs().filter((entry) => entry.action === action);

async function confirmedAutoStop(f) {
  await f.configure();
  f.used = 99;
  await f.guard.tick();
  assert.equal(f.stops, 1);
  f.instance.state.name = "stopped";
  f.advance();
  await f.guard.tick();
  const rule = f.guard.get(f.target);
  assert.equal(rule.pendingStop, false);
  assert.equal(rule.status, "stopped");
  assert.equal(rule.autoStoppedMonth, "2026-10");
}

const rollover = (f, date = "2026-11-01T00:05:00Z") => {
  f.now = date;
  f.used = 0;
};

test("custom login lifetimes, renewal, expiration and independent browsers", (t) => {
  const f = fixture(t);
  assert.throws(() => f.store.createSession(0), /有效期/);
  const before = Date.now(),
    a = f.store.createSession(72),
    b = f.store.createSession(24);
  assert.ok(Math.abs(a.expires - before - 72 * 3600000) < 1000);
  const renew = f.store.renewSession(a.token, 168);
  assert.equal(f.store.session(a.token).expires, renew.expires);
  assert.equal(f.store.session(b.token).expires, b.expires);
  f.store.db
    .prepare("UPDATE sessions SET expires=? WHERE hash=?")
    .run(Date.now() - 1, f.store.hash(a.token));
  assert.equal(f.store.session(a.token), null);
  assert.equal(f.store.renewSession(a.token, 24), null);
  f.store.deleteSession(b.token);
  assert.equal(f.store.session(b.token), null);
});

test("session API keeps cookie and SQLite expiry aligned and protects renewal", async (t) => {
  const f = fixture(t);
  const server = createApp(f.store, {}).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  t.after(() => new Promise((r) => server.close(r)));
  const origin = "http://127.0.0.1:" + server.address().port;
  const req = (path, body, headers = {}) =>
    fetch(origin + "/api" + path, {
      method: body ? "POST" : "GET",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  assert.equal((await req("/session", { hours: 24 })).status, 401);
  const response = await req("/setup", {
    password: "testing-password-long",
    sessionHours: 48,
  });
  assert.equal(response.status, 200);
  const cookie = response.headers.get("set-cookie").split(";")[0],
    session = await response.json();
  assert.match(
    response.headers.get("set-cookie"),
    /Max-Age=17279[89]|Max-Age=172800/,
  );
  const headers = { Cookie: cookie, "X-CSRF-Token": session.csrf };
  assert.equal(
    (
      await req(
        "/session",
        { hours: 24 },
        { ...headers, "X-CSRF-Token": "wrong" },
      )
    ).status,
    403,
  );
  assert.equal((await req("/session", { hours: 2161 }, headers)).status, 400);
  const renewed = await req("/session", { hours: 168 }, headers);
  assert.equal(renewed.status, 200);
  assert.match(
    renewed.headers.get("set-cookie"),
    /Max-Age=60479[89]|Max-Age=604800/,
  );
  const expiry = (await renewed.json()).expires;
  assert.equal(
    (await (await req("/auth", undefined, headers)).json()).expires,
    expiry,
  );
  assert.equal(
    (
      await req(
        "/traffic-limit",
        {
          ...f.target,
          enabled: false,
          thresholdPercent: 90,
          allowanceBytes: 1,
        },
        headers,
      )
    ).status,
    400,
  );
  assert.equal((await req("/logout", {}, headers)).status, 200);
  assert.equal((await req("/session", { hours: 24 }, headers)).status, 401);
});

test("each instance uses its current regional bundle allowance; checks are five minutes apart", async (t) => {
  const f = fixture(t);
  await f.guard.tick();
  assert.equal(f.calls, 0);
  await f.configure();
  await f.guard.tick();
  assert.equal(f.stops, 0);
  assert.equal(f.guard.get(f.target).usedPercent, 80);
  const calls = f.calls;
  await f.guard.tick();
  assert.equal(f.calls, calls);
  f.allowance = 80;
  f.advance();
  await f.guard.tick();
  assert.equal(f.stops, 1);
  assert.equal(f.guard.get(f.target).usedPercent, 100);
  assert.equal(f.guard.get(f.target).allowanceBytes, 80 * 1024 ** 3);
  assert.ok(f.store.logs().some((x) => x.action === "traffic-auto-stop"));
  f.advance();
  await f.guard.tick();
  assert.equal(f.stops, 1);
});

test("automatic stop updates its original audit row after confirming the stopped state", async (t) => {
  const f = fixture(t);
  await f.configure();
  f.used = 99;
  await f.guard.tick();
  const original = f.store
    .logs()
    .find((entry) => entry.action === "traffic-auto-stop");
  assert.equal(original.status, "submitted");
  assert.match(original.detail, /99\.00%.*90%/);
  f.instance.state.name = "stopped";
  f.advance();
  await f.guard.tick();
  const [final] = f.store
    .logs()
    .filter((entry) => entry.action === "traffic-auto-stop");
  assert.equal(final.id, original.id);
  assert.equal(final.status, "success");
  assert.match(final.detail, /已停止.*99\.00%.*90%/);
  assert.equal(f.store.logs().length, 2); // One configuration and one stop.
});

test("a disabled rule cancels a check already waiting for AWS metrics", async (t) => {
  const f = fixture(t);
  await f.configure();
  f.used = 99;
  let release, entered;
  const ready = new Promise((r) => {
    entered = r;
  });
  f.gateway.traffic = async () => {
    entered();
    return new Promise((r) => {
      release = r;
    });
  };
  const checking = f.guard.tick();
  await ready;
  await f.configure(false);
  release({ totals: { combined: 99 * 1024 ** 3 }, warnings: [] });
  await checking;
  assert.equal(f.stops, 0);
  assert.equal(f.guard.get(f.target).enabled, false);
});

test("deleting an account during configuration cannot leave an orphan rule", async (t) => {
  const f = fixture(t);
  const pending = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const send = f.gateway.send;
  f.gateway.send = async (...args) => {
    if (args[3] === "GetBundles") {
      entered.resolve();
      await pending.promise;
    }
    return send(...args);
  };
  const configure = f.configure();
  await entered.promise;
  f.store.deleteAccount(f.target.accountId);
  pending.resolve();
  await assert.rejects(configure, { status: 404 });
  assert.deepEqual(f.store.trafficLimits(), []);
});

test("overlapping guard workers claim a single stop, and last month's metrics cannot stop a new month", async (t) => {
  const f = fixture(t);
  await f.configure();
  f.used = 99;
  const other = new TrafficGuard(
    f.store,
    f.gateway,
    () => {},
    () => f.now,
  );
  await Promise.all([f.guard.tick(), other.tick()]);
  assert.equal(f.stops, 1);
  assert.equal(f.guard.get(f.target).pendingStop, true);

  const before = Date.parse("2026-10-31T23:59:59Z");
  let clock = before;
  f.guard.clock = () => clock;
  await f.configure();
  const original = f.gateway.traffic;
  f.gateway.traffic = (...args) => {
    clock = before + 2000;
    return original(...args);
  };
  await f.guard.tick();
  assert.equal(f.stops, 1);
  assert.ok(!f.guard.get(f.target).pendingStop);
});

test("missing metrics, partial failure and missing allowance never cause a stop", async (t) => {
  const f = fixture(t);
  await f.configure();
  f.used = null;
  await f.guard.tick();
  assert.equal(f.stops, 0);
  assert.equal(f.guard.get(f.target).status, "error");
  f.used = 99;
  f.warnings = ["NetworkOut failed"];
  f.advance();
  await f.guard.tick();
  assert.equal(f.stops, 0);
  f.warnings = [];
  f.allowance = 0;
  f.advance();
  await f.guard.tick();
  assert.equal(f.stops, 0);
});

test("rules bind to the instance ARN so a replacement with the same name is paused", async (t) => {
  const f = fixture(t);
  await f.configure();
  f.used = 99;
  f.instance.arn += "-replacement";
  await f.guard.tick();
  assert.equal(f.stops, 0);
  assert.equal(f.guard.get(f.target).status, "paused");
  f.advance();
  const before = f.calls;
  await f.guard.tick();
  assert.equal(f.calls, before);
});

test("restart preserves stop intent and never replays an ambiguous stop", async (t) => {
  const f = fixture(t);
  await f.configure();
  f.used = 99;
  f.gateway.perform = async () => {
    throw new Error("connection lost");
  };
  await f.guard.tick();
  assert.equal(f.guard.get(f.target).pendingStop, true);
  f.guard.stop();
  f.advance();
  const restarted = new TrafficGuard(
    f.store,
    {
      ...f.gateway,
      perform: async () => {
        throw Error("must not resubmit");
      },
    },
    () => {},
    () => f.now,
  );
  await restarted.tick();
  assert.equal(restarted.get(f.target).status, "uncertain");
  f.instance.state.name = "stopped";
  f.advance();
  await restarted.tick();
  assert.equal(restarted.get(f.target).pendingStop, false);
  assert.equal(restarted.get(f.target).status, "stopped");
});

test("confirmed stop permits protection after a manual restart", async (t) => {
  const f = fixture(t);
  await f.configure();
  f.used = 99;
  await f.guard.tick();
  assert.equal(f.stops, 1);
  f.instance.state.name = "stopped";
  f.advance();
  await f.guard.tick();
  f.instance.state.name = "running";
  f.advance();
  await f.guard.tick();
  assert.equal(f.stops, 2);
  f.instance.state.name = "stopped";
  f.advance();
  await f.guard.tick();
  f.instance.state.name = "running";
  f.used = 0;
  f.advance();
  await f.guard.tick();
  assert.equal(f.stops, 2);
});

test("confirmed prior-month auto-stop restarts after the billing reset and completes one audit lifecycle", async (t) => {
  const f = fixture(t);
  await confirmedAutoStop(f);
  rollover(f);
  await f.guard.tick();
  assert.equal(f.starts, 1);
  const [submitted] = auditEntries(f);
  assert.equal(submitted.status, "submitted");
  assert.ok(submitted.detail);
  assert.equal(f.guard.get(f.target).autoStoppedMonth, "2026-10");

  f.instance.state.name = "pending";
  f.advance();
  await f.guard.tick();
  assert.equal(f.starts, 1);
  assert.equal(auditEntries(f)[0].status, "submitted");
  f.instance.state.name = "running";
  f.advance();
  await f.guard.tick();
  assert.equal(auditEntries(f).length, 1);
  const [confirmed] = auditEntries(f);
  assert.equal(confirmed.id, submitted.id);
  assert.equal(confirmed.at, submitted.at);
  assert.equal(confirmed.status, "success");
  assert.ok(confirmed.detail);
  assert.notEqual(confirmed.detail, submitted.detail);
  assert.ok(!f.guard.get(f.target).autoStoppedMonth);
  assert.ok(!f.guard.get(f.target).pendingStart);

  f.advance();
  await f.guard.tick();
  assert.equal(f.stops, 1);
  assert.equal(f.starts, 1);
  assert.equal(f.guard.get(f.target).status, "monitoring");
  assert.equal(f.guard.get(f.target).usedPercent, 0);
  assert.equal(f.guard.get(f.target).periodStart, "2026-11-01T00:00:00.000Z");
});

test("UTC+8 local midnight is not a Lightsail billing reset; the UTC month boundary is", async (t) => {
  const f = fixture(t);
  await confirmedAutoStop(f);
  assert.ok(f.offsets.length);
  assert.ok(f.offsets.every((offset) => offset === 0));
  rollover(f, "2026-10-31T16:05:00Z"); // Nov 1, 00:05 in UTC+8.
  await f.guard.tick();
  assert.equal(f.starts, 0);
  assert.equal(f.guard.get(f.target).autoStoppedMonth, "2026-10");
  assert.equal(auditEntries(f).length, 0);
  f.now = "2026-10-31T23:55:00Z";
  await f.guard.tick();
  assert.equal(f.starts, 0);
  f.now = "2026-11-01T00:00:00Z";
  await f.guard.tick();
  assert.equal(f.starts, 1);
});

test("a stop is owned by its confirmed UTC month, not its submission or display month", async (t) => {
  const f = fixture(t);
  f.now = "2026-10-31T23:55:00Z";
  await f.configure();
  f.used = 99;
  await f.guard.tick();
  assert.equal(f.stops, 1);
  f.instance.state.name = "stopped";
  rollover(f);
  await f.guard.tick();
  assert.equal(f.guard.get(f.target).autoStoppedMonth, "2026-11");
  assert.equal(f.starts, 0);
  f.now = "2026-12-01T00:05:00Z";
  await f.guard.tick();
  assert.equal(f.starts, 1);
});

test("verified AWS stop completion before UTC rollover preserves prior-month restart eligibility even when observed later", async (t) => {
  const f = fixture(t);
  f.now = "2026-10-31T23:55:00Z";
  await f.configure();
  f.used = 99;
  await f.guard.tick();
  assert.equal(f.stops, 1);
  f.instance.state.name = "stopped";
  const send = f.gateway.send;
  f.gateway.send = async (...args) =>
    args[3] === "GetOperation" && args[4].operationId === "stop-1"
      ? {
          operation: {
            status: "Succeeded",
            statusChangedAt: new Date("2026-10-31T23:58:00Z"),
          },
        }
      : send(...args);
  rollover(f);
  await f.guard.tick();
  assert.equal(f.guard.get(f.target).autoStoppedMonth, "2026-10");
  assert.equal(f.starts, 0);
  f.advance();
  await f.guard.tick();
  assert.equal(f.starts, 1);
});

test("a manually stopped instance (even under a high-usage rule) is never automatically started", async (t) => {
  const f = fixture(t);
  f.instance.state.name = "stopped";
  f.used = 99;
  await f.configure();
  await f.guard.tick();
  assert.equal(f.stops, 0);
  assert.ok(!f.guard.get(f.target).autoStoppedMonth);
  rollover(f);
  await f.guard.tick();
  assert.equal(f.starts, 0);
  assert.equal(auditEntries(f).length, 0);
});

test("an ambiguous stop followed by a manual stop does not establish automatic restart ownership", async (t) => {
  const f = fixture(t);
  await f.configure();
  f.used = 99;
  const perform = f.gateway.perform;
  f.gateway.perform = async () => {
    throw Error("connection lost");
  };
  await f.guard.tick();
  assert.ok(f.guard.get(f.target).pendingStop);
  f.gateway.perform = perform;
  f.instance.state.name = "stopped";
  f.advance();
  await f.guard.tick();
  assert.ok(!f.guard.get(f.target).autoStoppedMonth);
  rollover(f);
  await f.guard.tick();
  assert.equal(f.starts, 0);
});

test("a rejected stop operation never establishes restart ownership, even if the instance is later stopped", async (t) => {
  const f = fixture(t);
  await f.configure();
  f.used = 99;
  await f.guard.tick();
  assert.equal(f.stops, 1);
  const send = f.gateway.send;
  f.gateway.send = async (...args) =>
    args[3] === "GetOperation"
      ? { operation: { status: "Failed", errorDetails: "operation rejected" } }
      : send(...args);
  f.instance.state.name = "stopped";
  f.advance();
  await f.guard.tick();
  assert.ok(!f.guard.get(f.target).autoStoppedMonth);
  assert.equal(auditEntries(f, "traffic-auto-stop")[0].status, "failed");
  rollover(f);
  await f.guard.tick();
  assert.equal(f.starts, 0);
});

test("a concurrent observation cannot erase an automatic stop while its AWS response is in flight", async (t) => {
  const f = fixture(t);
  await f.configure();
  f.used = 99;
  const submitted = Promise.withResolvers();
  const ack = Promise.withResolvers();
  const perform = f.gateway.perform;
  f.gateway.perform = async (input) => {
    const result = await perform(input);
    f.instance.state.name = "stopped";
    submitted.resolve();
    await ack.promise;
    return result;
  };
  const stop = f.guard.tick();
  await submitted.promise;
  const otherStore = new Store(f.dir);
  try {
    const other = new TrafficGuard(
      otherStore,
      f.gateway,
      () => {},
      () => f.now,
    );
    f.advance();
    await other.tick();
    const [whileSubmitting] = auditEntries(f, "traffic-auto-stop");
    const intent = f.guard.get(f.target).pendingStop;
    ack.resolve();
    await stop;
    assert.equal(whileSubmitting.status, "submitted");
    assert.equal(intent, true);
    assert.equal(f.stops, 1);
    const [confirmed] = auditEntries(f, "traffic-auto-stop");
    assert.equal(confirmed.id, whileSubmitting.id);
    assert.equal(confirmed.status, "success");
    assert.equal(f.guard.get(f.target).autoStoppedMonth, "2026-10");
  } finally {
    ack.resolve();
    await stop;
    otherStore.close();
  }
});

for (const liveState of ["pending", "running"]) {
  test(`an observed manual ${liveState} state clears stop ownership before a subsequent manual stop`, async (t) => {
    const f = fixture(t);
    await confirmedAutoStop(f);
    f.used = 0;
    f.instance.state.name = liveState;
    f.advance();
    await f.guard.tick();
    assert.ok(!f.guard.get(f.target).autoStoppedMonth);
    f.instance.state.name = "stopped";
    rollover(f);
    await f.guard.tick();
    assert.equal(f.starts, 0);
  });

  test(`rollover finds an instance already ${liveState} without calling StartInstance`, async (t) => {
    const f = fixture(t);
    await confirmedAutoStop(f);
    f.instance.state.name = liveState;
    rollover(f);
    await f.guard.tick();
    assert.equal(f.starts, 0);
    assert.ok(!f.guard.get(f.target).autoStoppedMonth);
    f.instance.state.name = "stopped";
    f.advance();
    await f.guard.tick();
    assert.equal(f.starts, 0);
  });
}

for (const action of ["start", "stop"]) {
  test(`a panel ${action} action cancels automatic restart intent even without an observed live restart`, async (t) => {
    const f = fixture(t);
    await confirmedAutoStop(f);
    await f.guard.manualIntervention({ ...f.target, action });
    assert.ok(!f.guard.get(f.target).autoStoppedMonth);
    rollover(f);
    await f.guard.tick();
    assert.equal(f.starts, 0);
  });
}

test("disabling protection revokes restart eligibility; re-enabling a stopped instance does not restore it", async (t) => {
  const f = fixture(t);
  await confirmedAutoStop(f);
  await f.configure(false);
  assert.ok(!f.guard.get(f.target).autoStoppedMonth);
  rollover(f);
  await f.guard.tick();
  assert.equal(f.starts, 0);
  await f.configure(true);
  await f.guard.tick();
  assert.equal(f.starts, 0);
  assert.ok(!f.guard.get(f.target).autoStoppedMonth);
});

test("a replaced ARN is paused at rollover without starting the replacement", async (t) => {
  const f = fixture(t);
  await confirmedAutoStop(f);
  f.instance.arn += "-replacement";
  rollover(f);
  await f.guard.tick();
  assert.equal(f.guard.get(f.target).status, "paused");
  assert.equal(f.starts, 0);
  f.advance();
  await f.guard.tick();
  assert.equal(f.starts, 0);
  assert.equal(auditEntries(f).length, 0);
});

test("an IAM-paused rule is excluded from automatic starts even after permissions recover", async (t) => {
  const f = fixture(t);
  await confirmedAutoStop(f);
  const send = f.gateway.send;
  f.gateway.send = async () => {
    throw Object.assign(Error("not authorized"), {
      name: "AccessDeniedException",
    });
  };
  f.advance();
  await f.guard.tick();
  assert.equal(f.guard.get(f.target).status, "paused");
  f.gateway.send = send;
  rollover(f);
  await f.guard.tick();
  assert.equal(f.starts, 0);
  assert.equal(auditEntries(f).length, 0);
});

test("independent SQLite guard workers atomically claim just one StartInstance", async (t) => {
  const f = fixture(t);
  await confirmedAutoStop(f);
  rollover(f);
  const otherStore = new Store(f.dir);
  try {
    const other = new TrafficGuard(
      otherStore,
      f.gateway,
      () => {},
      () => f.now,
    );
    // Both processes have already scanned the due index before either writes
    // its next-check deadline, so both actually contend for the SQLite claim.
    const [first] = f.store.dueTrafficLimits(f.now);
    const [second] = otherStore.dueTrafficLimits(f.now);
    await Promise.all([f.guard.check(first), other.check(second)]);
    assert.equal(f.starts, 1);
    assert.equal(auditEntries(f).length, 1);
    assert.ok(f.guard.get(f.target).pendingStart);
    assert.equal(
      other.get(f.target).pendingStart.auditId,
      auditEntries(f)[0].id,
    );
  } finally {
    otherStore.close();
  }
});

test("a stale overlapping check cannot mistake another worker's automatic restart for a manual start", async (t) => {
  const f = fixture(t);
  await confirmedAutoStop(f);
  rollover(f);
  const otherStore = new Store(f.dir);
  const delayedRead = Promise.withResolvers();
  const beforeRead = Promise.withResolvers();
  const performing = Promise.withResolvers();
  const ack = Promise.withResolvers();
  const send = f.gateway.send;
  const perform = f.gateway.perform;
  f.gateway.perform = async (input) => {
    const result = await perform(input);
    f.instance.state.name = "running";
    performing.resolve();
    await ack.promise;
    return result;
  };
  try {
    const other = new TrafficGuard(
      otherStore,
      {
        ...f.gateway,
        send: async (...args) => {
          if (args[3] === "GetInstance") {
            beforeRead.resolve();
            await delayedRead.promise;
          }
          return send(...args);
        },
      },
      () => {},
      () => f.now,
    );
    const [first] = f.store.dueTrafficLimits(f.now);
    const [second] = otherStore.dueTrafficLimits(f.now);
    const checking = other.check(second);
    await beforeRead.promise;
    const starting = f.guard.check(first);
    await performing.promise;
    delayedRead.resolve();
    await checking;
    const processing = auditEntries(f)[0];
    const intent = f.guard.get(f.target).pendingStart;
    ack.resolve();
    await starting;
    assert.equal(processing.status, "submitted");
    assert.equal(intent.auditId, processing.id);
    assert.equal(f.starts, 1);
    const [final] = auditEntries(f);
    assert.equal(auditEntries(f).length, 1);
    assert.equal(final.id, processing.id);
    assert.equal(final.status, "success");
  } finally {
    delayedRead.resolve();
    ack.resolve();
    otherStore.close();
  }
});

test("restart recovers an ambiguous StartInstance by observing actual state, never replaying it", async (t) => {
  const f = fixture(t);
  await confirmedAutoStop(f);
  rollover(f);
  const perform = f.gateway.perform;
  f.gateway.perform = async (input) => {
    await perform(input);
    throw Error("connection lost after request submission");
  };
  await f.guard.tick();
  assert.equal(f.starts, 1);
  const [original] = auditEntries(f);
  assert.equal(original.status, "submitted");
  assert.equal(f.guard.get(f.target).pendingStart.auditId, original.id);
  f.guard.stop();
  f.gateway.perform = perform;
  const reopened = new Store(f.dir);
  try {
    const restarted = new TrafficGuard(
      reopened,
      f.gateway,
      () => {},
      () => f.now,
    );
    f.advance();
    await restarted.tick();
    assert.equal(f.starts, 1);
    f.instance.state.name = "pending";
    f.advance();
    await restarted.tick();
    assert.equal(f.starts, 1);
    f.instance.state.name = "running";
    f.advance();
    await restarted.tick();
    const [confirmed] = auditEntries(f);
    assert.equal(auditEntries(f).length, 1);
    assert.equal(confirmed.id, original.id);
    assert.equal(confirmed.status, "success");
    assert.ok(!restarted.get(f.target).pendingStart);
    assert.ok(!restarted.get(f.target).autoStoppedMonth);
  } finally {
    reopened.close();
  }
});

test("a timed-out ambiguous start fails closed instead of replaying a stopped instance", async (t) => {
  const f = fixture(t);
  await confirmedAutoStop(f);
  rollover(f);
  const perform = f.gateway.perform;
  f.gateway.perform = async (input) => {
    await perform(input);
    throw Error("connection lost after request submission");
  };
  await f.guard.tick();
  const [original] = auditEntries(f);
  assert.equal(original.status, "submitted");
  f.gateway.perform = perform;
  for (let n = 0; n < 10; n++) {
    f.advance();
    await f.guard.tick();
  }
  assert.equal(f.starts, 1);
  assert.equal(auditEntries(f).length, 1);
  const [final] = auditEntries(f);
  assert.equal(final.id, original.id);
  assert.equal(final.status, "failed");
  assert.ok(final.detail);
  assert.ok(!f.guard.get(f.target).autoStoppedMonth);
  f.now = "2026-12-01T00:05:00Z";
  await f.guard.tick();
  assert.equal(f.starts, 1);
});

test("an instance remaining pending beyond the start confirmation deadline cannot trigger replay", async (t) => {
  const f = fixture(t);
  await confirmedAutoStop(f);
  rollover(f);
  await f.guard.tick();
  assert.equal(f.starts, 1);
  const [original] = auditEntries(f);
  f.instance.state.name = "pending";
  for (let n = 0; n < 4; n++) {
    f.advance();
    await f.guard.tick();
  }
  assert.equal(f.starts, 1);
  const [failed] = auditEntries(f);
  assert.equal(auditEntries(f).length, 1);
  assert.equal(failed.id, original.id);
  assert.equal(failed.status, "failed");
  assert.ok(!f.guard.get(f.target).pendingStart);
  assert.ok(!f.guard.get(f.target).autoStoppedMonth);
  f.instance.state.name = "stopped";
  f.advance();
  await f.guard.tick();
  assert.equal(f.starts, 1);
});

test("stale prior-cycle metric summaries must not immediately stop an automatically restarted instance", async (t) => {
  const f = fixture(t);
  await confirmedAutoStop(f);
  rollover(f);
  await f.guard.tick();
  assert.equal(f.starts, 1);
  const traffic = f.gateway.traffic;
  f.gateway.traffic = async () => ({
    totals: { combined: 99 * 1024 ** 3 },
    warnings: [],
    start: "2026-10-01T00:00:00.000Z",
    end: "2026-10-31T23:55:00.000Z",
  });
  f.instance.state.name = "running";
  f.advance();
  await f.guard.tick();
  f.advance();
  await f.guard.tick();
  assert.equal(f.stops, 1);
  assert.equal(f.starts, 1);
  assert.equal(auditEntries(f)[0].status, "success");
  f.gateway.traffic = traffic;
  f.advance();
  await f.guard.tick();
  assert.equal(f.guard.get(f.target).usedPercent, 0);
  assert.equal(f.guard.get(f.target).status, "monitoring");
});

test("an explicit transient start rejection retries at the next check without duplicate audit entries", async (t) => {
  const f = fixture(t);
  await confirmedAutoStop(f);
  rollover(f);
  const perform = f.gateway.perform;
  let attempts = 0;
  f.gateway.perform = async (input) => {
    attempts++;
    if (attempts === 1)
      throw Object.assign(Error("request throttled"), {
        name: "ThrottlingException",
      });
    return perform(input);
  };
  await f.guard.tick();
  assert.equal(attempts, 1);
  const [original] = auditEntries(f);
  assert.equal(original.status, "submitted");
  await f.guard.tick();
  assert.equal(attempts, 1);
  f.advance();
  await f.guard.tick();
  assert.equal(attempts, 2);
  assert.equal(f.starts, 1);
  assert.equal(auditEntries(f).length, 1);
  f.instance.state.name = "running";
  f.advance();
  await f.guard.tick();
  const [final] = auditEntries(f);
  assert.equal(auditEntries(f).length, 1);
  assert.equal(final.id, original.id);
  assert.equal(final.status, "success");
});

test("a confirmed transient AWS operation failure retries once on the same lifecycle audit", async (t) => {
  const f = fixture(t);
  await confirmedAutoStop(f);
  rollover(f);
  const send = f.gateway.send;
  f.gateway.send = async (...args) =>
    args[3] === "GetOperation" && args[4].operationId === "start-1"
      ? {
          operation: {
            status: "Failed",
            errorCode: "ThrottlingException",
            errorDetails: "request throttled",
          },
        }
      : send(...args);
  await f.guard.tick();
  assert.equal(f.starts, 1);
  const [original] = auditEntries(f);
  assert.equal(original.status, "submitted");
  f.advance();
  await f.guard.tick();
  assert.equal(f.starts, 2);
  f.instance.state.name = "running";
  f.advance();
  await f.guard.tick();
  const [final] = auditEntries(f);
  assert.equal(auditEntries(f).length, 1);
  assert.equal(final.id, original.id);
  assert.equal(final.status, "success");
});

test("clearing an auto-start processing audit during a transient retry does not recreate it", async (t) => {
  const f = fixture(t);
  await confirmedAutoStop(f);
  rollover(f);
  const perform = f.gateway.perform;
  f.gateway.perform = async () => {
    throw Object.assign(Error("request throttled"), {
      name: "ThrottlingException",
    });
  };
  await f.guard.tick();
  assert.equal(auditEntries(f).length, 1);
  f.store.clearLogs();
  f.gateway.perform = perform;
  f.advance();
  await f.guard.tick();
  f.instance.state.name = "running";
  f.advance();
  await f.guard.tick();
  assert.equal(f.starts, 1);
  assert.ok(!f.guard.get(f.target).autoStoppedMonth);
  assert.equal(auditEntries(f).length, 0);
});

test("repeated explicit transient start failures exhaust a bounded retry budget without audit spam", async (t) => {
  const f = fixture(t);
  await confirmedAutoStop(f);
  rollover(f);
  let attempts = 0;
  f.gateway.perform = async () => {
    attempts++;
    throw Object.assign(Error("request throttled"), {
      name: "ThrottlingException",
    });
  };
  await f.guard.tick();
  const [original] = auditEntries(f);
  for (let n = 0; n < 10; n++) {
    f.advance();
    await f.guard.tick();
  }
  assert.equal(attempts, 3);
  assert.equal(auditEntries(f).length, 1);
  const [final] = auditEntries(f);
  assert.equal(final.id, original.id);
  assert.equal(final.status, "failed");
  assert.match(final.detail, /throttled/i);
});

test("StartInstance IAM denial completes the failed audit and permanently pauses the rule until reconfigured", async (t) => {
  const f = fixture(t);
  await confirmedAutoStop(f);
  rollover(f);
  let attempts = 0;
  f.gateway.perform = async () => {
    attempts++;
    throw Object.assign(Error("not authorized to start"), {
      name: "AccessDeniedException",
    });
  };
  await f.guard.tick();
  assert.equal(f.guard.get(f.target).status, "paused");
  assert.equal(auditEntries(f).length, 1);
  const [failed] = auditEntries(f);
  assert.equal(failed.status, "failed");
  assert.match(failed.detail, /not authorized to start/);
  f.advance();
  await f.guard.tick();
  assert.equal(attempts, 1);
  assert.equal(auditEntries(f).length, 1);
});

test("draining awaits an accepted automatic start and starts no new work", async (t) => {
  const f = fixture(t);
  await confirmedAutoStop(f);
  rollover(f);
  const enter = Promise.withResolvers();
  const release = Promise.withResolvers();
  const perform = f.gateway.perform;
  f.gateway.perform = async (input) => {
    enter.resolve();
    await release.promise;
    return perform(input);
  };
  const checking = f.guard.tick();
  await enter.promise;
  const drained = f.guard.drain();
  await f.guard.tick();
  assert.equal(f.guard.closed, false);
  assert.equal(f.starts, 0);
  assert.ok(f.guard.get(f.target).pendingStart);
  f.guard.kick();
  release.resolve();
  await Promise.all([checking, drained]);
  assert.equal(f.starts, 1);
  assert.equal(auditEntries(f).length, 1);
  assert.ok(f.guard.get(f.target).pendingStart.accepted);
  assert.equal(f.guard.closed, true);
  f.advance();
  await f.guard.tick();
  assert.equal(f.starts, 1);
});

test("draining before stopped-state verification prevents a fresh month-rollover start", async (t) => {
  const f = fixture(t);
  await confirmedAutoStop(f);
  rollover(f);
  const send = f.gateway.send;
  const enter = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.gateway.send = async (...args) => {
    if (args[3] === "GetInstance") {
      enter.resolve();
      await release.promise;
    }
    return send(...args);
  };
  const checking = f.guard.tick();
  await enter.promise;
  const drained = f.guard.drain();
  release.resolve();
  await Promise.all([checking, drained]);
  assert.equal(f.starts, 0);
  assert.ok(!f.guard.get(f.target).pendingStart);
  assert.equal(auditEntries(f).length, 0);
});

test("IAM denial pauses a rule and disabling does not depend on AWS availability", async (t) => {
  const f = fixture(t);
  await f.configure();
  f.used = 99;
  f.gateway.perform = async () => {
    throw Object.assign(new Error("not authorized"), {
      name: "AccessDeniedException",
    });
  };
  await f.guard.tick();
  assert.equal(f.guard.get(f.target).status, "paused");
  f.gateway.send = async () => {
    throw Error("unavailable");
  };
  await f.configure(false);
  assert.equal(f.guard.get(f.target).enabled, false);
});

test("stop checks are non-overlapping, and account deletion removes its rules", async (t) => {
  const f = fixture(t);
  await f.configure();
  f.used = 99;
  await Promise.all([f.guard.tick(), f.guard.tick(), f.guard.tick()]);
  assert.equal(f.stops, 1);
  f.store.deleteAccount(f.target.accountId);
  assert.equal(f.guard.get(f.target), null);
});

test("draining preserves an accepted stop's audit and suppresses queued follow-up ticks", async (t) => {
  const f = fixture(t);
  await f.configure();
  f.used = 99;
  const submit = Promise.withResolvers();
  const ack = Promise.withResolvers();
  const auditIds = [];
  f.gateway.perform = async () => {
    submit.resolve();
    await ack.promise;
    return { operations: [{ id: "in-flight" }] };
  };
  f.guard.onStop = async (_target, result, auditId) => {
    await new Promise(setImmediate);
    assert.equal(result.operations[0].id, "in-flight");
    auditIds.push(auditId);
  };
  f.guard.start();
  await submit.promise;
  f.advance();
  f.guard.kick();
  const drained = f.guard.drain();
  const callsWhileSubmitting = f.calls;
  await f.guard.tick();
  assert.equal(f.guard.closed, false);
  assert.equal(f.calls, callsWhileSubmitting);
  assert.equal(auditIds.length, 0);
  ack.resolve();
  await drained;
  const record = f.store.logs().find((r) => r.action === "traffic-auto-stop");
  assert.deepEqual(auditIds, [record.id]);
  assert.ok(f.guard.get(f.target).pendingStop);
  assert.ok(!f.guard.get(f.target).autoStoppedMonth); // Not yet confirmed stopped.
  const calls = f.calls;
  f.guard.start();
  f.guard.kick();
  assert.equal(f.calls, calls);
  assert.ok(f.guard.closed);
});

test("draining during metric collection cannot begin a fresh stop", async (t) => {
  const f = fixture(t);
  await f.configure();
  f.used = 99;
  const metrics = f.gateway.traffic;
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  f.gateway.traffic = async (...args) => {
    entered.resolve();
    await resume.promise;
    return metrics(...args);
  };
  const checking = f.guard.tick();
  await entered.promise;
  const drained = f.guard.drain();
  resume.resolve();
  await Promise.all([checking, drained]);
  assert.equal(f.stops, 0);
  assert.ok(!f.guard.get(f.target).pendingStop);
});

test("rules and expiry survive SQLite close and reopen", async (t) => {
  const f = fixture(t);
  await f.configure();
  const session = f.store.createSession(168);
  const other = new Store(f.dir);
  assert.equal(other.trafficLimits()[0].thresholdPercent, 90);
  assert.equal(other.session(session.token).expires, session.expires);
  other.close();
});

test("hourly history and five-minute tails are disjoint, including half-hour timezones", async () => {
  const gateway = new AwsGateway({ account: () => ({ id: "a" }) }),
    calls = [];
  gateway.send = async (_a, _s, _r, _c, p) => {
    calls.push(p);
    return {
      metricData: Array.from(
        { length: (p.endTime - p.startTime) / (p.period * 1000) },
        (_, n) => ({
          timestamp: new Date(p.startTime.getTime() + n * p.period * 1000),
          sum: p.period,
        }),
      ),
    };
  };
  const target = { accountId: "a", id: "example", region: "us-east-1" };
  const data = await gateway.traffic(
    target,
    "today",
    new Date("2026-10-10T20:43:00Z"),
    330,
  );
  assert.equal(data.start, "2026-10-10T18:30:00.000Z");
  assert.equal(data.end, "2026-10-10T20:40:00.000Z");
  assert.equal(data.totals.combined, 2 * 130 * 60);
  const ins = calls.filter((p) => p.metricName === "NetworkIn");
  assert.deepEqual(
    ins.map((p) => p.period),
    [300, 3600, 300],
  );
  assert.equal(ins[0].endTime.getTime(), ins[1].startTime.getTime());
  assert.equal(ins[1].endTime.getTime(), ins[2].startTime.getTime());
  assert.equal(
    trafficLimit.safeParse({ ...target, enabled: true, thresholdPercent: -1 })
      .success,
    false,
  );
});

test("UTC billing-window metric aggregation discards stale points returned by Lightsail", async () => {
  const gateway = new AwsGateway({ account: () => ({ id: "a" }) });
  const queries = [];
  gateway.send = async (_a, _s, _r, command, query) => {
    assert.equal(command, "GetInstanceMetricData");
    queries.push(query);
    return {
      metricData: [
        { timestamp: new Date("2026-10-31T23:55:00Z"), sum: 100 * 1024 ** 3 },
        { timestamp: new Date("2026-11-01T00:00:00Z"), sum: 1024 },
      ],
    };
  };
  const data = await gateway.traffic(
    { accountId: "a", id: "example", region: "us-east-1" },
    "month",
    new Date("2026-11-01T00:05:00Z"),
    0,
  );
  assert.equal(data.start, "2026-11-01T00:00:00.000Z");
  assert.equal(data.end, "2026-11-01T00:05:00.000Z");
  assert.ok(queries.every((q) => q.startTime.toISOString() === data.start));
  assert.equal(data.totals.combined, 2048);
  assert.deepEqual(data.samples, { inbound: 1, outbound: 1 });
});

test("resource completion checks its rule immediately without waiting for the periodic deadline", async (t) => {
  const f = fixture(t);
  await f.configure();
  await f.guard.tick();
  assert.equal(f.stops, 0);
  f.used = 99;
  f.guard.kick = () => {};
  const job = {
    id: "user-start",
    accountId: f.target.accountId,
    region: f.target.region,
    action: "start",
    resources: ["instances"],
    instances: [{ name: f.target.id, stage: "done" }],
  };
  f.guard.resourceUpdated(job);
  await f.guard.tick();
  assert.equal(f.stops, 1);
  const calls = f.calls;
  f.guard.resourceUpdated(job);
  await f.guard.tick();
  assert.equal(f.calls, calls);
});

test("resource completion during an in-flight check is queued and retains its due deadline", async (t) => {
  const f = fixture(t);
  await f.configure();
  const normalTraffic = f.gateway.traffic;
  let release, entered;
  const waiting = new Promise((r) => {
    entered = r;
  });
  const gate = new Promise((r) => {
    release = r;
  });
  let count = 0;
  f.gateway.traffic = async (...args) => {
    const result = await normalTraffic(...args);
    count++;
    if (count === 1) {
      entered();
      await gate;
    }
    return result;
  };
  const checking = f.guard.tick();
  await waiting;
  f.used = 99;
  const job = {
    id: "during-check",
    accountId: f.target.accountId,
    region: f.target.region,
    action: "start",
    resources: ["instances"],
    instances: [{ name: f.target.id, stage: "done" }],
  };
  f.guard.resourceUpdated(job);
  release();
  await checking;
  for (let n = 0; n < 20 && f.guard.busy; n++) await new Promise(setImmediate);
  assert.equal(count, 2);
  assert.equal(f.stops, 1);
  assert.equal(f.guard.get(f.target).lastResourceJob, job.id);
});
