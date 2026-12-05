import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { auditActionLabel } from "../shared/audit-actions.ts";
import { createApp } from "../server/app.mjs";
import { Store } from "../server/store.mjs";
import * as V from "../server/validation.mjs";

function fixture(t) {
  const root = import.meta.dirname;
  const dir = mkdtempSync(join(root, "audit-test-"));
  const store = new Store(dir);
  t.after(() => {
    store.close();
    assert.ok(dir.startsWith(root + "\\") || dir.startsWith(root + "/"));
    rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

test("audit labels cover resource actions and preserve professional terms", () => {
  const actions = [
    ...V.action.shape.action.options,
    ...V.staticIp.shape.action.options.map((action) => `static-ip-${action}`),
    "setup",
    "refresh",
    "add-account",
    "verify-account",
    "delete-account",
    "launch",
    "launch-network",
    "operation-complete",
    "rotate-ip-rollback",
    "rotate-ip-cleanup",
    "open-port",
    "close-port",
    "download-default-key",
    "ssh-connect",
    "traffic-limit",
    "traffic-auto-stop",
    "traffic-auto-start",
    "traffic-auto-stop-check",
  ];
  for (const action of actions) {
    const label = auditActionLabel(action);
    assert.match(label, /\p{Script=Han}/u, action);
    assert.ok(!label.startsWith("其他操作"), action);
  }
  assert.equal(auditActionLabel("enable-ipv6"), "启用 IPv6");
  assert.equal(auditActionLabel("ssh-connect"), "SSH 终端");
  assert.equal(auditActionLabel("static-ip-attach"), "绑定静态 IP");
  assert.equal(auditActionLabel("启动实例"), "启动实例");
  assert.equal(auditActionLabel("future-action"), "其他操作（future-action）");
  assert.equal(auditActionLabel("toString"), "其他操作（toString）");
});

test("clearing deletes hidden audit records and preserves other persistent data", (t) => {
  const store = fixture(t);
  store.setPassword("audit-test-password");
  const session = store.createSession();
  const account = store.saveAccount(
    { name: "test", region: "us-east-1" },
    {
      authType: "keys",
      accessKeyId: "test-key",
      secretAccessKey: "test-secret",
    },
  );
  const rule = { key: "rule", accountId: account.id, enabled: false };
  const job = { id: "job", status: "complete", at: Date.now() };
  store.saveTrafficLimit(rule);
  store.saveLaunchNetwork(job);
  for (let i = 0; i < 250; i++)
    store.audit({ action: "start", target: `instance-${i}` });
  assert.equal(store.logs().length, 200);
  assert.equal(store.clearLogs(), 250);
  assert.deepEqual(store.logs(), []);
  assert.equal(store.clearLogs(), 0);
  assert.ok(store.session(session.token));
  assert.ok(store.verifyPassword("audit-test-password"));
  assert.equal(
    store.account(account.id).credentials.secretAccessKey,
    "test-secret",
  );
  assert.deepEqual(store.trafficLimit(rule.key), rule);
  assert.deepEqual(store.launchNetwork(job.id), job);
  store.audit({ action: "stop", target: "new-operation" });
  assert.equal(store.logs()[0].target, "new-operation");
});

test("retention and pagination keep the newest records across timestamp ties", (t) => {
  const store = fixture(t);
  store.db
    .exec(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<5001)
    INSERT INTO audit(id,at,action,status) SELECT CAST(n AS TEXT),'same','start','success' FROM seq;
    WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<5001)
    INSERT INTO resource_snapshots SELECT CAST(n AS TEXT),'all',1,2,'{}' FROM seq;`);
  assert.equal(store.logPage(0).total, 5000);
  assert.equal(store.logs()[0].id, "5001");
  assert.deepEqual(store.logs().slice(0, 30), store.logPage(0).items);
  assert.equal(store.logPage(999).items.at(-1).id, "2");
  assert.ok(store.saveSnapshot("2", "all", 3, 4, { items: [2] }));
  assert.equal(
    store.db.prepare("SELECT count(*) AS n FROM resource_snapshots").get().n,
    5000,
  );
  assert.equal(
    store.db.prepare("SELECT 1 FROM resource_snapshots WHERE key='1'").get(),
    undefined,
  );
  const plan = store.db
    .prepare(
      "EXPLAIN QUERY PLAN SELECT * FROM audit ORDER BY at DESC,rowid DESC LIMIT 30",
    )
    .all();
  assert.ok(plan.every((row) => !row.detail.includes("TEMP B-TREE")));
});

test("password and session revocation roll back together on storage errors", (t) => {
  const store = fixture(t);
  store.setPassword("original");
  const session = store.createSession();
  store.db.exec(`CREATE TRIGGER fail_revocation BEFORE DELETE ON sessions
    BEGIN SELECT RAISE(ABORT, 'write failed'); END;`);
  assert.throws(() => store.setPassword("replacement"), /write failed/);
  assert.ok(store.verifyPassword("original"));
  assert.ok(store.session(session.token));
  store.db.exec("DROP TRIGGER fail_revocation");
  store.setPassword("replacement");
  assert.equal(store.session(session.token), null);
});

test("a failing shutdown hook still releases other workers, listeners and SQLite", (t) => {
  const store = fixture(t);
  let stopped = false;
  store.onClose.add(() => {
    throw Error("stop failed");
  });
  store.onClose.add(() => {
    stopped = true;
  });
  store.onEvent.add(() => {});
  assert.throws(() => store.close(), AggregateError);
  assert.ok(stopped);
  assert.equal(store.onEvent.size, 0);
  assert.equal(store.db.isOpen, false);
  store.close();
});

test("audit deletion requires session, CSRF and trusted origin without invalidating AWS reads", async (t) => {
  const store = fixture(t);
  store.setPassword("audit-test-password");
  const session = store.createSession();
  for (let i = 0; i < 230; i++) store.audit({ action: "start" });
  let scans = 0;
  const gateway = {
    async scan() {
      scans++;
      return { items: [], errors: [] };
    },
  };
  const server = createApp(store, gateway, {
    dist: "missing-dist",
    publicOrigin: "",
  }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  t.after(
    () =>
      new Promise((r) => {
        server.close(r);
        server.closeAllConnections();
      }),
  );
  const base = `http://127.0.0.1:${server.address().port}`;
  const cookie = { Cookie: `panel_session=${session.token}` };
  const authenticated = {
    ...cookie,
    "X-CSRF-Token": session.csrf,
    Origin: base,
  };
  const get = (path) => fetch(base + path, { headers: cookie });
  const remove = (headers = {}) =>
    fetch(base + "/api/audit", { method: "DELETE", headers });
  assert.equal((await fetch(base + "/api/audit")).status, 401);
  assert.equal((await fetch(base + "/api/audit?page=0")).status, 401);
  assert.equal((await get("/api/audit?page=-1")).status, 400);
  const first = await (await get("/api/audit?page=0")).json();
  const next = await (await get("/api/audit?page=1")).json();
  assert.equal(first.total, 230);
  assert.equal(first.items.length, 30);
  assert.equal(next.items.length, 30);
  assert.ok(!next.items.some((r) => first.items.some((x) => x.id === r.id)));
  assert.equal((await remove()).status, 401);
  assert.equal((await remove(cookie)).status, 403);
  assert.equal(
    (await remove({ ...authenticated, "X-CSRF-Token": "wrong" })).status,
    403,
  );
  assert.equal(
    (await remove({ ...authenticated, Origin: "https://untrusted.example" }))
      .status,
    403,
  );
  assert.equal(
    (await remove({ ...authenticated, "Sec-Fetch-Site": "cross-site" })).status,
    403,
  );
  assert.equal(
    store.db.prepare("SELECT count(*) AS n FROM audit").get().n,
    230,
  );
  const instances =
    "/api/instances?accountId=all&service=lightsail&region=us-east-1";
  assert.equal((await get(instances)).status, 200);
  assert.equal(scans, 1);
  const result = await remove(authenticated);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { deleted: 230 });
  assert.deepEqual(await (await get("/api/audit")).json(), { items: [] });
  assert.equal((await get(instances)).status, 200);
  assert.equal(scans, 1);
  assert.deepEqual(await (await remove(authenticated)).json(), { deleted: 0 });
  store.audit({ action: "ssh-connect", target: "new-session" });
  const { items } = await (await get("/api/audit")).json();
  assert.equal(items.length, 1);
  assert.equal(items[0].action, "ssh-connect");
});
