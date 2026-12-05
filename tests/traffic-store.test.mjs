import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Store } from "../server/store.mjs";

const now = Date.parse("2026-11-01T00:05:00Z");

function directory(t) {
  const dir = mkdtempSync(join(import.meta.dirname, "traffic-store-"));
  const stores = [];
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    open() {
      const store = new Store(dir);
      stores.push(store);
      return store;
    },
  };
}

function setup(t) {
  const files = directory(t);
  const store = files.open();
  const account = store.saveAccount(
    { name: "test", region: "us-east-1" },
    { accessKeyId: "test-key", secretAccessKey: "test-secret" },
  );
  const rule = {
    accountId: account.id,
    region: "us-east-1",
    id: "example",
    key: JSON.stringify([account.id, "us-east-1", "example"]),
    revision: "revision-one",
    enabled: true,
    instanceArn: "arn:example",
    status: "monitoring",
  };
  store.saveTrafficLimit(rule);
  return { ...files, store, rule };
}

test("legacy SQLite traffic limits cannot acquire restart ownership merely from historical stop fields", (t) => {
  const files = directory(t);
  const old = new DatabaseSync(join(files.dir, "panel.sqlite"));
  old.exec(
    "CREATE TABLE traffic_limits(id TEXT PRIMARY KEY,body TEXT NOT NULL)",
  );
  const insert = old.prepare("INSERT INTO traffic_limits VALUES(?,?)");
  for (const pendingStop of [true, false]) {
    const rule = {
      key: `legacy-${pendingStop}`,
      enabled: true,
      revision: "old",
      status: "stopped",
      lastStoppedAt: "2026-10-16T12:00:00.000Z",
      pendingStop,
    };
    insert.run(rule.key, JSON.stringify(rule));
  }
  old.close();
  const store = files.open();
  assert.equal(store.trafficLimits().length, 2);
  for (const rule of store.trafficLimits()) {
    assert.equal(rule.autoStoppedMonth, undefined);
    assert.equal(
      store.beginTrafficStart(rule.key, rule.revision, "2026-11", "start", now),
      null,
    );
    assert.equal(rule.lastStoppedAt, "2026-10-16T12:00:00.000Z");
  }
  assert.deepEqual(store.logs(), []);
});

test("stop and next-month start claims are atomic across SQLite connections and survive reopening", (t) => {
  const { store, rule, open } = setup(t);
  const other = open();
  const { key, revision } = rule;
  let observedIntent;
  store.onEvent.add((type, row) => {
    if (type === "audit" && row.status === "submitted")
      observedIntent = other.trafficLimit(key);
  });
  const stopId = store.beginTrafficStop(key, revision, "2026-10", "stop", now);
  assert.ok(stopId);
  assert.equal(observedIntent.pendingStopAuditId, stopId);
  assert.equal(
    other.beginTrafficStop(key, revision, "2026-10", "stop", now),
    null,
  );
  assert.equal(
    other.beginTrafficStart(key, revision, "2026-11", "start", now),
    null,
  );
  other.patchTrafficLimit(
    key,
    revision,
    { stopAccepted: true },
    { pendingStopAuditId: stopId },
  );
  const confirmed = store.finishTrafficStop(
    key,
    revision,
    stopId,
    { status: "stopped", autoStoppedMonth: "2026-10" },
    { status: "success", detail: "stopped confirmed" },
  );
  assert.equal(confirmed.autoStoppedMonth, "2026-10");
  assert.equal(confirmed.pendingStop, false);
  assert.equal(
    other.beginTrafficStart(key, revision, "2026-10", "start", now),
    null,
  );
  assert.equal(
    other.beginTrafficStart(
      key,
      revision,
      "2026-11",
      "premature start",
      Date.parse("2026-10-31T16:05:00Z"),
    ),
    null,
  );
  const startId = store.beginTrafficStart(
    key,
    revision,
    "2026-11",
    "start",
    now,
  );
  assert.ok(startId);
  assert.deepEqual(observedIntent.pendingStart, {
    month: "2026-11",
    auditId: startId,
    attempt: 1,
    at: now,
  });
  assert.equal(
    other.beginTrafficStart(key, revision, "2026-11", "start", now),
    null,
  );
  store.close();
  other.close();
  const reopened = open();
  const pending = reopened.trafficLimit(key).pendingStart;
  assert.equal(pending.auditId, startId);
  assert.equal(
    reopened.beginTrafficStart(key, revision, "2026-11", "start", now),
    null,
  );
  const complete = reopened.finishTrafficStart(
    key,
    revision,
    startId,
    { status: "monitoring" },
    { status: "success", detail: "running confirmed" },
    pending.attempt,
  );
  assert.equal(complete.pendingStart, undefined);
  assert.equal(complete.autoStoppedMonth, undefined);
  assert.deepEqual(
    reopened.logs().map(({ id, status }) => ({ id, status })),
    [
      { id: startId, status: "success" },
      { id: stopId, status: "success" },
    ],
  );
});

test("a confirmed rejection reuses the original start audit and bounds retry claims", (t) => {
  const { store, rule, open } = setup(t);
  const other = open();
  const { key, revision } = rule;
  store.patchTrafficLimit(key, revision, {
    autoStoppedMonth: "2026-10",
    status: "stopped",
  });
  const auditId = store.beginTrafficStart(
    key,
    revision,
    "2026-11",
    "start",
    now,
  );
  assert.ok(auditId);
  const interval = 300_000;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const next = now + attempt * interval;
    const retry = store.finishTrafficStart(
      key,
      revision,
      auditId,
      { status: "error", startRetryAt: next },
      { status: "submitted", detail: "retry" },
      attempt,
    );
    assert.equal(retry.pendingStart, undefined);
    assert.equal(retry.autoStoppedMonth, "2026-10");
    assert.equal(
      other.beginTrafficStart(key, revision, "2026-11", "start", next - 1),
      null,
    );
    assert.equal(
      other.beginTrafficStart(key, revision, "2026-11", "retry", next),
      auditId,
    );
    // A late observer from the previous attempt must not clear the newer claim,
    // despite both attempts deliberately sharing the processing audit ID.
    assert.equal(
      store.finishTrafficStart(
        key,
        revision,
        auditId,
        { status: "monitoring" },
        { status: "success", detail: "stale" },
        attempt,
      ),
      null,
    );
    assert.equal(store.logs().length, 1);
  }
  assert.equal(store.trafficLimit(key).pendingStart.attempt, 3);
  store.finishTrafficStart(
    key,
    revision,
    auditId,
    { status: "error" },
    { status: "failed", detail: "retry limit reached" },
    3,
  );
  assert.equal(
    store.beginTrafficStart(
      key,
      revision,
      "2026-11",
      "start",
      now + 3 * interval,
    ),
    null,
  );
  assert.equal(store.trafficLimit(key).autoStoppedMonth, undefined);
  assert.equal(store.logs()[0].id, auditId);
  assert.equal(store.logs()[0].status, "failed");
});

test("manual intervention and reconfiguration retire stale claims; disabled and paused rows cannot claim", (t) => {
  const { store, rule, open } = setup(t);
  const other = open();
  const { key, revision } = rule;
  store.patchTrafficLimit(key, revision, { autoStoppedMonth: "2026-10" });
  const auditId = store.beginTrafficStart(
    key,
    revision,
    "2026-11",
    "start",
    now,
  );
  assert.ok(auditId);
  const manual = other.cancelTrafficRestart(key);
  assert.notEqual(manual.revision, revision);
  assert.equal(manual.autoStoppedMonth, undefined);
  assert.equal(manual.pendingStart, undefined);
  assert.equal(store.logs()[0].status, "failed");
  assert.equal(
    store.patchTrafficLimit(key, revision, { autoStoppedMonth: "2026-10" }),
    null,
  );
  assert.equal(
    store.finishTrafficStart(
      key,
      revision,
      auditId,
      {},
      { status: "success" },
      1,
    ),
    null,
  );
  assert.equal(
    store.replaceTrafficLimit({ ...rule, enabled: false }, revision),
    false,
  );
  assert.equal(
    store.patchTrafficLimit(key, manual.revision, {
      autoStoppedMonth: "2026-10",
      status: "paused",
    }).status,
    "paused",
  );
  assert.equal(
    store.beginTrafficStart(key, manual.revision, "2026-11", "start", now),
    null,
  );
  assert.equal(
    store.replaceTrafficLimit(
      {
        ...rule,
        enabled: false,
        autoStoppedMonth: "2026-10",
        revision: "disabled",
      },
      manual.revision,
    ),
    true,
  );
  assert.equal(store.trafficLimit(key).autoStoppedMonth, undefined);
  assert.equal(
    store.beginTrafficStart(key, "disabled", "2026-11", "start", now),
    null,
  );
});

test("unaccepted stop intent cannot become restart ownership even on stopped-state observation", (t) => {
  const { store, rule } = setup(t);
  const { key, revision } = rule;
  const auditId = store.beginTrafficStop(key, revision, "2026-10", "stop", now);
  const completed = store.finishTrafficStop(
    key,
    revision,
    auditId,
    { status: "stopped", autoStoppedMonth: "2026-10" },
    { status: "success", detail: "observed stopped" },
  );
  assert.equal(completed.autoStoppedMonth, undefined);
  assert.equal(
    store.beginTrafficStart(key, revision, "2026-11", "start", now),
    null,
  );
});

test("a stale observer cannot cancel a newer claim or overwrite a concurrent acknowledgement", (t) => {
  const { store, rule, open } = setup(t);
  const other = open();
  const { key, revision } = rule;
  const stopId = store.beginTrafficStop(key, revision, "2026-10", "stop", now);
  const before = other.trafficLimit(key);
  store.patchTrafficLimit(key, revision, { stopAccepted: true });
  assert.equal(
    other.finishTrafficStop(
      key,
      revision,
      stopId,
      { status: "stopped" },
      { status: "failed", detail: "stale" },
      { stopAccepted: before.stopAccepted },
    ),
    null,
  );
  store.finishTrafficStop(
    key,
    revision,
    stopId,
    { status: "stopped", autoStoppedMonth: "2026-10" },
    { status: "success" },
  );
  assert.equal(
    other.beginTrafficStop(key, revision, "2026-10", "stale stop", now),
    null,
  );
  const prior = other.trafficLimit(key);
  const startId = store.beginTrafficStart(
    key,
    revision,
    "2026-11",
    "start",
    now,
  );
  assert.equal(
    other.cancelTrafficRestart(key, revision, {
      autoStoppedMonth: prior.autoStoppedMonth,
      pendingStart: prior.pendingStart,
    }),
    null,
  );
  const intent = other.trafficLimit(key).pendingStart;
  store.patchTrafficLimit(
    key,
    revision,
    { pendingStart: { ...intent, sawStarting: true } },
    { pendingStart: intent },
  );
  assert.equal(
    other.finishTrafficStart(
      key,
      revision,
      startId,
      { status: "stopped", startRetryAt: now + 300_000 },
      { status: "submitted", detail: "stale rejection" },
      1,
      { pendingStart: intent },
    ),
    null,
  );
  assert.equal(other.trafficLimit(key).pendingStart.sawStarting, true);
});

test("retrying a cleared audit never recreates a user-removed processing entry", (t) => {
  const { store, rule } = setup(t);
  const { key, revision } = rule;
  store.patchTrafficLimit(key, revision, { autoStoppedMonth: "2026-10" });
  const auditId = store.beginTrafficStart(
    key,
    revision,
    "2026-11",
    "start",
    now,
  );
  store.finishTrafficStart(
    key,
    revision,
    auditId,
    { startRetryAt: now + 300_000 },
    { status: "submitted", detail: "retry" },
    1,
  );
  store.clearLogs();
  assert.equal(
    store.beginTrafficStart(key, revision, "2026-11", "retry", now + 300_000),
    auditId,
  );
  store.finishTrafficStart(
    key,
    revision,
    auditId,
    { status: "monitoring" },
    { status: "success", detail: "running confirmed" },
    2,
  );
  assert.deepEqual(store.logs(), []);
  assert.equal(store.trafficLimit(key).autoStoppedMonth, undefined);
});

test("configuration cannot resurrect an ownership marker changed while AWS was queried", (t) => {
  const { store, rule, open } = setup(t);
  const other = open();
  const { key, revision } = rule;
  store.patchTrafficLimit(key, revision, { autoStoppedMonth: "2026-10" });
  const config = { ...other.trafficLimit(key), revision: "edited" };
  const auditId = store.beginTrafficStart(
    key,
    revision,
    "2026-11",
    "start",
    now,
  );
  store.finishTrafficStart(
    key,
    revision,
    auditId,
    { status: "monitoring" },
    { status: "success", detail: "running confirmed" },
    1,
  );
  assert.equal(other.replaceTrafficLimit(config, revision), true);
  assert.equal(store.trafficLimit(key).autoStoppedMonth, undefined);
});

test("account removal retires a pending start without leaving a processing audit", (t) => {
  const { store, rule, open } = setup(t);
  const other = open();
  const { key, revision } = rule;
  store.patchTrafficLimit(key, revision, { autoStoppedMonth: "2026-10" });
  const auditId = store.beginTrafficStart(
    key,
    revision,
    "2026-11",
    "start",
    now,
  );
  other.deleteAccount(rule.accountId);
  assert.equal(store.trafficLimit(key), null);
  assert.equal(store.logs()[0].id, auditId);
  assert.equal(store.logs()[0].status, "failed");
  assert.equal(
    store.finishTrafficStart(
      key,
      revision,
      auditId,
      {},
      { status: "success" },
      1,
    ),
    null,
  );
});

test("pausing a retry-waiting rule atomically finalizes the original audit with its actual reason", (t) => {
  const { store, rule, open } = setup(t);
  const other = open();
  const { key, revision } = rule;
  store.patchTrafficLimit(key, revision, { autoStoppedMonth: "2026-10" });
  const auditId = store.beginTrafficStart(
    key,
    revision,
    "2026-11",
    "start",
    now,
  );
  store.finishTrafficStart(
    key,
    revision,
    auditId,
    { startRetryAt: now + 300_000 },
    { status: "submitted", detail: "retry" },
    1,
  );
  const detail = "AccessDeniedException: IAM denied GetInstance";
  const checkedAt = new Date(now).toISOString();
  assert.equal(
    other.pauseTrafficLimit(
      key,
      revision,
      { startAuditId: "stale" },
      detail,
      checkedAt,
    ),
    null,
  );
  const paused = other.pauseTrafficLimit(
    key,
    revision,
    { startAuditId: auditId },
    detail,
    checkedAt,
  );
  assert.equal(paused.status, "paused");
  assert.equal(paused.checkedAt, checkedAt);
  assert.equal(paused.autoStoppedMonth, undefined);
  assert.equal(paused.startAttempts, undefined);
  assert.equal(paused.startAuditId, undefined);
  assert.equal(store.logs()[0].status, "failed");
  assert.equal(store.logs()[0].detail, detail);
  assert.equal(
    store.beginTrafficStart(key, revision, "2026-11", "retry", now + 300_000),
    null,
  );
});
